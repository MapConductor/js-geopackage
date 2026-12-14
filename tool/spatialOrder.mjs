// Puts the rows of a GeoPackage's feature tables in spatial order, and says
// whether a file needs it.
//
// Why: a map reads a GeoPackage over HTTP Range one block at a time (64 KB),
// and a tile wants the features in one small area. SQLite stores a table's
// rows by rowid -- the feature id -- so when ids follow the order the data was
// collected in rather than where the features are, every feature of a tile
// sits in a block of its own. Measured on 2.5 million buildings: twelve tiles
// took 4,774 requests and 300 MB in such a file, 59 requests and 3.7 MB with
// the same rows in spatial order.
//
// So the ids are given out again along a Hilbert curve through the features'
// box centres, the R-tree is built again in that order, and VACUUM writes the
// rows out in id order. Feature ids change; what refers to them inside the
// file (gpkg_metadata_reference) is carried over, and a table something else
// refers to (a foreign key, the related tables extension) is left as it is.
//
// Needs node:sqlite (Node 22.13 or later), nothing else.

import { DatabaseSync } from 'node:sqlite';
import { existsSync, rmSync } from 'node:fs';

/** Bytes the browser reader fetches at a time. */
export const BLOCK_BYTES = 64 * 1024;

/** Features next to each other on the map, taken as what one tile needs. */
const WINDOW = 1000;

/** How far above the best possible a table may be before it is called scattered. */
const SCATTERED_RATIO = 3;

/**
 * How well each feature table of the GeoPackage at `path` is laid out for
 * reading by area.
 *
 * @returns per table: `blocksPerWindow`, the 64 KB blocks read for
 *   {@link WINDOW} features that are neighbours on the map; `bestBlocks`, the
 *   same with the rows in spatial order; `scattered` when it is several times
 *   that. A table that cannot be judged has `reason` instead.
 */
export function checkGeoPackage(path) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        return featureTables(db).map(({ table, column }) => checkTable(db, table, column));
    } finally {
        db.close();
    }
}

/**
 * Writes the GeoPackage at `source` to `target` with the rows of its feature
 * tables in spatial order. `source` is not changed; `target` must not exist.
 *
 * @param options.tables only these feature tables (all by default)
 * @returns per table: `sorted`, or `skipped` with the reason
 */
export function sortGeoPackage(source, target, options = {}) {
    if (existsSync(target)) throw new Error(`${target} already exists`);
    const input = new DatabaseSync(source, { readOnly: true });
    try {
        featureTables(input); // a GeoPackage at all
        input.exec(`VACUUM INTO ${quoteString(target)}`);
    } finally {
        input.close();
    }
    const db = new DatabaseSync(target);
    try {
        db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF');
        const wanted = options.tables ? new Set(options.tables) : null;
        const tables = featureTables(db).filter(({ table }) => !wanted || wanted.has(table));
        if (wanted) {
            const known = new Set(tables.map(({ table }) => table));
            const unknown = [...wanted].filter((table) => !known.has(table));
            if (unknown.length > 0) throw new Error(`no feature table named ${unknown.join(', ')}`);
        }
        const results = tables.map(({ table, column }) => sortTable(db, table, column));
        // Rows in id order, pages one after another, and the R-tree compact.
        db.exec('VACUUM');
        const integrity = db.prepare('PRAGMA integrity_check').all();
        if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
            throw new Error(`the result fails SQLite's integrity check: ${JSON.stringify(integrity.slice(0, 3))}`);
        }
        db.close();
        return results;
    } catch (error) {
        if (db.isOpen) db.close();
        rmSync(target, { force: true });
        throw error;
    }
}

function featureTables(db) {
    const known = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'gpkg_geometry_columns'`).get();
    if (!known) throw new Error('not a GeoPackage: there is no gpkg_geometry_columns table');
    return db
        .prepare('SELECT table_name AS table_name, column_name AS column_name FROM gpkg_geometry_columns ORDER BY table_name')
        .all()
        .map((row) => ({ table: row.table_name, column: row.column_name }));
}

// ---- judging ----

function checkTable(db, table, column) {
    const pk = integerPrimaryKey(db, table);
    if (!pk) return { table, reason: 'it has no INTEGER PRIMARY KEY' };
    const features = boxes(db, table, column, pk);
    if (features.count === 0) return { table, rows: 0, scattered: false, blocksPerWindow: 0, bestBlocks: 0 };

    // Where each row is: a table's leaf pages in tree order hold its rows in
    // rowid order, so counting cells down them gives each rowid its page.
    const pageSize = db.prepare('PRAGMA page_size').get().page_size;
    const leaves = db
        .prepare(`SELECT pageno, ncell FROM dbstat WHERE name = ? AND pagetype = 'leaf' ORDER BY path`)
        .all(table);
    const byId = Float64Array.from(features.ids).sort();
    const pageByRank = new Uint32Array(byId.length);
    let next = 0;
    for (const leaf of leaves) {
        for (let i = 0; i < leaf.ncell && next < byId.length; i++) pageByRank[next++] = leaf.pageno;
    }
    const blockOf = (id) => {
        let lo = 0;
        let hi = byId.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (byId[mid] < id) lo = mid + 1;
            else hi = mid;
        }
        return Math.floor(((pageByRank[lo] || 1) - 1) * pageSize / BLOCK_BYTES);
    };

    const order = hilbertOrder(features);
    const window = Math.min(WINDOW, order.length);
    const windows = Math.max(1, Math.floor(order.length / window));
    let blocks = 0;
    for (let w = 0; w < windows; w++) {
        const seen = new Set();
        for (let i = w * window; i < (w + 1) * window; i++) seen.add(blockOf(features.ids[order[i]]));
        blocks += seen.size;
    }
    const blocksPerWindow = blocks / windows;
    const bestBlocks = Math.max(1, Math.ceil((leaves.length * pageSize * window) / features.count / BLOCK_BYTES));
    return {
        table,
        rows: features.count,
        blocksPerWindow: Math.round(blocksPerWindow * 10) / 10,
        bestBlocks,
        scattered: blocksPerWindow > bestBlocks * SCATTERED_RATIO,
    };
}

// ---- sorting ----

function sortTable(db, table, column) {
    const pk = integerPrimaryKey(db, table);
    if (!pk) return { table, skipped: 'it has no INTEGER PRIMARY KEY, so its rows cannot be put in another order' };
    const referrer = referredToBy(db, table);
    if (referrer) return { table, skipped: `${referrer} refers to its feature ids, which sorting changes` };

    const features = boxes(db, table, column, pk);
    const order = hilbertOrder(features);
    if (order.every((index, i) => features.ids[index] === i + 1)) return { table, sorted: features.count, unchanged: true };

    const T = quoteName(table);
    const P = quoteName(pk);
    const rtree = rtreeName(db, table, column);
    db.exec('BEGIN');
    try {
        db.exec('CREATE TEMP TABLE mc_id (old INTEGER PRIMARY KEY, new INTEGER NOT NULL)');
        const map = db.prepare('INSERT INTO temp.mc_id VALUES (?, ?)');
        order.forEach((index, i) => map.run(features.ids[index], i + 1));

        // GDAL's R-tree triggers call functions this SQLite does not have, and
        // the R-tree is built again anyway: off while the ids move.
        const triggers = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`).all(table);
        for (const trigger of triggers) db.exec(`DROP TRIGGER ${quoteName(trigger.name)}`);

        // Two passes, so no id is ever taken twice: first all below every id
        // there is, then to 1..n.
        const lowest = db.prepare(`SELECT MIN(${P}) AS v FROM ${T}`).get().v;
        const base = Math.min(Number(lowest), 0);
        db.prepare(`UPDATE ${T} SET ${P} = ? - (SELECT new FROM temp.mc_id WHERE old = ${T}.${P})`).run(base);
        db.prepare(`UPDATE ${T} SET ${P} = ? - ${P}`).run(base);

        if (rtree) {
            const R = quoteName(rtree);
            const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(rtree).sql;
            db.exec(`CREATE TEMP TABLE mc_box AS SELECT m.new AS id, r.minx, r.maxx, r.miny, r.maxy
                     FROM ${R} r JOIN temp.mc_id m ON m.old = r.id`);
            db.exec(`DROP TABLE ${R}`);
            db.exec(sql);
            db.exec(`INSERT INTO ${R} SELECT id, minx, maxx, miny, maxy FROM temp.mc_box ORDER BY id`);
            db.exec('DROP TABLE temp.mc_box');
        }
        if (hasTable(db, 'gpkg_metadata_reference')) {
            db.prepare(
                `UPDATE gpkg_metadata_reference SET row_id_value = (SELECT new FROM temp.mc_id WHERE old = row_id_value)
                 WHERE table_name = ? AND row_id_value IS NOT NULL`,
            ).run(table);
        }
        if (hasTable(db, 'sqlite_sequence')) {
            db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(features.count, table);
        }
        for (const trigger of triggers) db.exec(trigger.sql);
        db.exec('DROP TABLE temp.mc_id');
        db.exec('COMMIT');
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
    return { table, sorted: features.count };
}

/** What, if anything, refers to the ids of `table` from outside it. */
function referredToBy(db, table) {
    const lower = table.toLowerCase();
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all();
    for (const { name } of tables) {
        const keys = db.prepare(`PRAGMA foreign_key_list(${quoteName(name)})`).all();
        if (keys.some((key) => String(key.table).toLowerCase() === lower)) return `a foreign key in ${name}`;
    }
    if (hasTable(db, 'gpkgext_relations')) {
        const relation = db
            .prepare(
                `SELECT 1 FROM gpkgext_relations WHERE lower(base_table_name) = ? OR lower(related_table_name) = ? OR lower(mapping_table_name) = ?`,
            )
            .get(lower, lower, lower);
        if (relation) return 'the related tables extension (gpkgext_relations)';
    }
    return null;
}

// ---- reading what is there ----

function integerPrimaryKey(db, table) {
    const columns = db.prepare(`PRAGMA table_info(${quoteName(table)})`).all();
    const keys = columns.filter((c) => c.pk > 0);
    if (keys.length !== 1 || String(keys[0].type).toUpperCase() !== 'INTEGER') return null;
    return keys[0].name;
}

function rtreeName(db, table, column) {
    const name = `rtree_${table}_${column}`;
    return hasTable(db, name) ? name : null;
}

function hasTable(db, name) {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ?`).get(name);
}

/**
 * Every row's id and box centre: from the R-tree when the table has one (the
 * boxes GDAL keeps), else from each geometry. A row with no geometry, or an
 * empty one, has a NaN centre and goes last.
 */
function boxes(db, table, column, pk) {
    const T = quoteName(table);
    const P = quoteName(pk);
    const rtree = rtreeName(db, table, column);
    // Three numbers a row, in typed arrays: about 24 bytes a feature, never the rows themselves.
    const count = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${T}`).get().n);
    const ids = new Float64Array(count);
    const xs = new Float64Array(count).fill(NaN);
    const ys = new Float64Array(count).fill(NaN);
    const statement = rtree
        ? db.prepare(
              `SELECT t.${P}, (r.minx + r.maxx) / 2, (r.miny + r.maxy) / 2
               FROM ${T} t LEFT JOIN ${quoteName(rtree)} r ON r.id = t.${P}`,
          )
        : db.prepare(`SELECT ${P}, ${quoteName(column)} FROM ${T}`);
    statement.setReturnArrays?.(true);
    let i = 0;
    for (const row of statement.iterate()) {
        const [id, a, b] = Array.isArray(row) ? row : Object.values(row);
        ids[i] = Number(id);
        if (rtree) {
            if (a !== null) xs[i] = a;
            if (b !== null) ys[i] = b;
        } else {
            const box = geometryBox(a);
            if (box) {
                xs[i] = (box.minX + box.maxX) / 2;
                ys[i] = (box.minY + box.maxY) / 2;
            }
        }
        i++;
    }
    return { count: i, ids: ids.subarray(0, i), xs: xs.subarray(0, i), ys: ys.subarray(0, i) };
}

/** Indexes into `features`, along a Hilbert curve through their extent; ties keep id order. */
function hilbertOrder(features) {
    const { count, ids, xs, ys } = features;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < count; i++) {
        if (!Number.isFinite(xs[i]) || !Number.isFinite(ys[i])) continue;
        minX = Math.min(minX, xs[i]);
        maxX = Math.max(maxX, xs[i]);
        minY = Math.min(minY, ys[i]);
        maxY = Math.max(maxY, ys[i]);
    }
    const keys = new Float64Array(count);
    const spanX = maxX - minX || 1;
    const spanY = maxY - minY || 1;
    for (let i = 0; i < count; i++) {
        if (!Number.isFinite(xs[i]) || !Number.isFinite(ys[i])) {
            keys[i] = Infinity;
            continue;
        }
        const x = Math.min(SIDE - 1, Math.floor(((xs[i] - minX) / spanX) * SIDE));
        const y = Math.min(SIDE - 1, Math.floor(((ys[i] - minY) / spanY) * SIDE));
        keys[i] = hilbert(x, y);
    }
    const order = new Uint32Array(count);
    for (let i = 0; i < count; i++) order[i] = i;
    order.sort((a, b) => keys[a] - keys[b] || ids[a] - ids[b]);
    return order;
}

/** Cells along each side of the curve's grid. */
const SIDE = 1 << 16;

/** Distance along the Hilbert curve of cell (x, y). */
export function hilbert(x, y) {
    let d = 0;
    for (let s = SIDE >> 1; s > 0; s >>= 1) {
        const rx = (x & s) > 0 ? 1 : 0;
        const ry = (y & s) > 0 ? 1 : 0;
        d += s * s * ((3 * rx) ^ ry);
        if (ry === 0) {
            if (rx === 1) {
                x = s - 1 - x;
                y = s - 1 - y;
            }
            const t = x;
            x = y;
            y = t;
        }
    }
    return d;
}

/**
 * The box of a GeoPackage geometry blob: from its header when it has one
 * (GDAL leaves it out for points), else from the WKB. Null when empty.
 */
export function geometryBox(blob) {
    if (!(blob instanceof Uint8Array) || blob.length < 8 || blob[0] !== 0x47 || blob[1] !== 0x50) return null;
    const flags = blob[3];
    if (flags & 0x10) return null; // empty
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const little = (flags & 1) === 1;
    const envelope = (flags >> 1) & 7;
    if (envelope >= 1 && envelope <= 4) {
        const at = 8;
        return {
            minX: view.getFloat64(at, little),
            maxX: view.getFloat64(at + 8, little),
            minY: view.getFloat64(at + 16, little),
            maxY: view.getFloat64(at + 24, little),
        };
    }
    const sizes = [0, 32, 48, 48, 64];
    const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    readWkb(view, 8 + (sizes[envelope] ?? 0), box);
    return Number.isFinite(box.minX) ? box : null;
}

/** Widens `box` by the WKB geometry at `at`; returns where it ends. */
function readWkb(view, at, box) {
    const little = view.getUint8(at) === 1;
    let type = view.getUint32(at + 1, little);
    at += 5;
    // ISO (1000s) and extended (high bits) both say Z and M.
    let dims = 2;
    if (type & 0x80000000) dims++;
    if (type & 0x40000000) dims++;
    type &= 0x0fffffff;
    if (type >= 1000) {
        dims += [0, 1, 1, 2][Math.floor(type / 1000)] ?? 0;
        type %= 1000;
    }
    const point = () => {
        const x = view.getFloat64(at, little);
        const y = view.getFloat64(at + 8, little);
        at += dims * 8;
        if (Number.isNaN(x) || Number.isNaN(y)) return; // POINT EMPTY
        box.minX = Math.min(box.minX, x);
        box.maxX = Math.max(box.maxX, x);
        box.minY = Math.min(box.minY, y);
        box.maxY = Math.max(box.maxY, y);
    };
    const points = () => {
        const n = view.getUint32(at, little);
        at += 4;
        for (let i = 0; i < n; i++) point();
    };
    switch (type) {
        case 1:
            point();
            return at;
        case 2: // linestring
        case 8: // circular string
            points();
            return at;
        case 3: // polygon
        case 17: {
            // triangle
            const rings = view.getUint32(at, little);
            at += 4;
            for (let i = 0; i < rings; i++) points();
            return at;
        }
        default: {
            // multi*, collections, compound curves, curve polygons, surfaces
            const parts = view.getUint32(at, little);
            at += 4;
            for (let i = 0; i < parts; i++) at = readWkb(view, at, box);
            return at;
        }
    }
}

function quoteName(name) {
    return `"${String(name).replace(/"/g, '""')}"`;
}

function quoteString(text) {
    return `'${String(text).replace(/'/g, "''")}'`;
}
