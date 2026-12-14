import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { checkGeoPackage, geometryBox, sortGeoPackage } from '../tool/spatialOrder.mjs';

// A GeoPackage whose rows are in random order is written out with them along
// a Hilbert curve: the same features, numbered again, the R-tree rebuilt for
// the new numbers, GDAL's triggers kept, and what refers to the ids inside
// the file carried over. A table something else refers to is left alone.

const SIDE = 40; // features on a 40 x 40 grid

/** Seeded shuffle, so a failure reproduces. */
function shuffled(items, seed = 7) {
    const out = [...items];
    let s = seed;
    for (let i = out.length - 1; i > 0; i--) {
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        const j = s % (i + 1);
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

/** A GeoPackage geometry blob: little-endian, srs 4326, with or without an XY envelope. */
function gpb(wkb, box) {
    const header = Buffer.alloc(8 + (box ? 32 : 0));
    header.write('GP', 0, 'latin1');
    header[2] = 0;
    header[3] = 1 | (box ? 2 : 0);
    header.writeInt32LE(4326, 4);
    if (box) [box.minX, box.maxX, box.minY, box.maxY].forEach((v, i) => header.writeDoubleLE(v, 8 + i * 8));
    return Buffer.concat([header, wkb]);
}

function pointWkb(x, y) {
    const b = Buffer.alloc(21);
    b[0] = 1;
    b.writeUInt32LE(1, 1);
    b.writeDoubleLE(x, 5);
    b.writeDoubleLE(y, 13);
    return b;
}

function squareWkb(x, y) {
    const ring = [
        [x, y],
        [x + 0.5, y],
        [x + 0.5, y + 0.5],
        [x, y],
    ];
    const b = Buffer.alloc(9 + 4 + ring.length * 16);
    b[0] = 1;
    b.writeUInt32LE(3, 1);
    b.writeUInt32LE(1, 5);
    b.writeUInt32LE(ring.length, 9);
    ring.forEach(([px, py], i) => {
        b.writeDoubleLE(px, 13 + i * 16);
        b.writeDoubleLE(py, 21 + i * 16);
    });
    return b;
}

/**
 * - `area`: squares with an R-tree and GDAL's triggers (which call functions
 *   only GDAL has), in random order, with a metadata reference to one row
 * - `spot`: points with no envelope and no R-tree, in random order
 * - `parcel` plus `owner` with a foreign key to it
 */
function writeFixture() {
    const dir = mkdtempSync(join(tmpdir(), 'mc-gpkg-sort-'));
    const path = join(dir, 'in.gpkg');
    const db = new DatabaseSync(path);
    db.exec(`
      PRAGMA application_id = 1196444487;
      CREATE TABLE gpkg_spatial_ref_sys (srs_name TEXT NOT NULL, srs_id INTEGER NOT NULL PRIMARY KEY,
        organization TEXT NOT NULL, organization_coordsys_id INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT);
      INSERT INTO gpkg_spatial_ref_sys VALUES ('WGS 84', 4326, 'EPSG', 4326, 'GEOGCS[]', NULL);
      CREATE TABLE gpkg_contents (table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL, identifier TEXT UNIQUE,
        description TEXT DEFAULT '', min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE, srs_id INTEGER);
      CREATE TABLE gpkg_geometry_columns (table_name TEXT NOT NULL, column_name TEXT NOT NULL,
        geometry_type_name TEXT NOT NULL, srs_id INTEGER NOT NULL, z TINYINT NOT NULL, m TINYINT NOT NULL,
        CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name));
      CREATE TABLE gpkg_metadata_reference (reference_scope TEXT NOT NULL, table_name TEXT, column_name TEXT,
        row_id_value INTEGER, timestamp DATETIME, md_file_id INTEGER NOT NULL, md_parent_id INTEGER);
      CREATE TABLE area (fid INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, geom POLYGON, name TEXT);
      CREATE VIRTUAL TABLE rtree_area_geom USING rtree(id, minx, maxx, miny, maxy);
      CREATE TRIGGER rtree_area_geom_insert AFTER INSERT ON area WHEN (new.geom NOT NULL AND NOT ST_IsEmpty(NEW.geom))
        BEGIN INSERT OR REPLACE INTO rtree_area_geom VALUES (NEW.fid, ST_MinX(NEW.geom), ST_MaxX(NEW.geom),
          ST_MinY(NEW.geom), ST_MaxY(NEW.geom)); END;
      CREATE TRIGGER rtree_area_geom_delete AFTER DELETE ON area WHEN old.geom NOT NULL
        BEGIN DELETE FROM rtree_area_geom WHERE id = OLD.fid; END;
      CREATE TABLE spot (fid INTEGER PRIMARY KEY, geom POINT, name TEXT);
      CREATE TABLE parcel (fid INTEGER PRIMARY KEY, geom POINT);
      CREATE TABLE owner (id INTEGER PRIMARY KEY, parcel INTEGER REFERENCES parcel (fid));
      INSERT INTO gpkg_contents (table_name, data_type, srs_id) VALUES ('area', 'features', 4326), ('spot', 'features', 4326),
        ('parcel', 'features', 4326);
      INSERT INTO gpkg_geometry_columns VALUES ('area', 'geom', 'POLYGON', 4326, 0, 0), ('spot', 'geom', 'POINT', 4326, 0, 0),
        ('parcel', 'geom', 'POINT', 4326, 0, 0);`);

    const cells = [];
    for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) cells.push({ x, y, name: `${x},${y}` });
    db.exec('DROP TRIGGER rtree_area_geom_insert'); // no ST_ functions here; put back below
    const insertArea = db.prepare('INSERT INTO area (fid, geom, name) VALUES (?, ?, ?)');
    const insertBox = db.prepare('INSERT INTO rtree_area_geom VALUES (?, ?, ?, ?, ?)');
    const insertSpot = db.prepare('INSERT INTO spot (fid, geom, name) VALUES (?, ?, ?)');
    const insertParcel = db.prepare('INSERT INTO parcel (fid, geom) VALUES (?, ?)');
    shuffled(cells).forEach((c, i) => {
        const box = { minX: c.x, maxX: c.x + 0.5, minY: c.y, maxY: c.y + 0.5 };
        insertArea.run(i + 1, gpb(squareWkb(c.x, c.y), box), c.name);
        insertBox.run(i + 1, box.minX, box.maxX, box.minY, box.maxY);
    });
    shuffled(cells, 99).forEach((c, i) => insertSpot.run(1000 + i * 3, gpb(pointWkb(c.x, c.y)), c.name));
    shuffled(cells, 5).forEach((c, i) => insertParcel.run(i + 1, gpb(pointWkb(c.x, c.y))));
    db.exec(`CREATE TRIGGER rtree_area_geom_insert AFTER INSERT ON area WHEN (new.geom NOT NULL AND NOT ST_IsEmpty(NEW.geom))
        BEGIN INSERT OR REPLACE INTO rtree_area_geom VALUES (NEW.fid, ST_MinX(NEW.geom), ST_MaxX(NEW.geom),
          ST_MinY(NEW.geom), ST_MaxY(NEW.geom)); END;`);
    const marked = db.prepare(`SELECT fid FROM area WHERE name = '17,23'`).get().fid;
    db.prepare(`INSERT INTO gpkg_metadata_reference VALUES ('row', 'area', NULL, ?, NULL, 1, NULL)`).run(marked);
    db.prepare(`INSERT INTO owner VALUES (1, 5)`).run();
    db.close();
    return { dir, path };
}

/** Average jump on the map between consecutive ids: small when the ids follow the ground. */
function meanStep(path, table) {
    const db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare(`SELECT geom FROM ${table} ORDER BY fid`).all();
    db.close();
    let total = 0;
    for (let i = 1; i < rows.length; i++) {
        const a = geometryBox(rows[i - 1].geom);
        const b = geometryBox(rows[i].geom);
        total += Math.hypot(a.minX - b.minX, a.minY - b.minY);
    }
    return total / (rows.length - 1);
}

describe('sortGeoPackage', () => {
    const { dir, path } = writeFixture();
    const before = readFileSync(path);
    const target = join(dir, 'out.gpkg');
    const results = sortGeoPackage(path, target);

    it('sorts what it can and says why it left the rest', () => {
        assert.deepEqual(
            results.map((r) => [r.table, r.sorted ?? null, r.skipped ? /foreign key in owner/.test(r.skipped) : null]),
            [
                ['area', SIDE * SIDE, null],
                ['parcel', null, true],
                ['spot', SIDE * SIDE, null],
            ],
        );
        assert.ok(readFileSync(path).equals(before), 'the source is not touched');
    });

    it('numbers the rows 1..n along the ground', () => {
        const db = new DatabaseSync(target, { readOnly: true });
        for (const table of ['area', 'spot']) {
            const ids = db.prepare(`SELECT fid FROM ${table} ORDER BY fid`).all().map((r) => r.fid);
            assert.deepEqual(ids, Array.from({ length: SIDE * SIDE }, (_, i) => i + 1));
        }
        db.close();
        // A Hilbert walk over a grid moves one cell at a time.
        assert.ok(meanStep(target, 'area') < 1.1, `area step ${meanStep(target, 'area')}`);
        assert.ok(meanStep(target, 'spot') < 1.1, `spot step ${meanStep(target, 'spot')}`);
        assert.ok(meanStep(path, 'area') > 5);
    });

    it('keeps every feature with its attributes, and the R-tree matches the new ids', () => {
        const db = new DatabaseSync(target, { readOnly: true });
        const old = new DatabaseSync(path, { readOnly: true });
        for (const table of ['area', 'spot']) {
            const pairs = (d) =>
                d
                    .prepare(`SELECT name, hex(geom) AS g FROM ${table}`)
                    .all()
                    .map((r) => `${r.name}|${r.g}`)
                    .sort();
            assert.deepEqual(pairs(db), pairs(old));
        }
        const boxes = db.prepare('SELECT a.geom, r.minx, r.maxx, r.miny, r.maxy FROM area a JOIN rtree_area_geom r ON r.id = a.fid').all();
        assert.equal(boxes.length, SIDE * SIDE);
        for (const b of boxes) {
            const box = geometryBox(b.geom);
            assert.deepEqual([b.minx, b.maxx, b.miny, b.maxy], [box.minX, box.maxX, box.minY, box.maxY]);
        }
        db.close();
        old.close();
    });

    it("keeps GDAL's triggers and carries metadata references over", () => {
        const db = new DatabaseSync(target, { readOnly: true });
        const triggers = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).all().map((r) => r.name);
        assert.deepEqual(triggers, ['rtree_area_geom_delete', 'rtree_area_geom_insert']);
        const ref = db.prepare('SELECT row_id_value AS id FROM gpkg_metadata_reference').get().id;
        assert.equal(db.prepare('SELECT name FROM area WHERE fid = ?').get(ref).name, '17,23');
        assert.equal(db.prepare('SELECT parcel FROM owner').get().parcel, 5);
        db.close();
    });

    it('tells a scattered table from an ordered one', () => {
        const verdict = (p) => Object.fromEntries(checkGeoPackage(p).map((r) => [r.table, r.scattered]));
        // Small tables span few blocks; judged on a table big enough to matter below.
        assert.equal(verdict(target).area, false);
    });

    it('refuses to overwrite, and names tables it does not have', () => {
        assert.throws(() => sortGeoPackage(path, target), /already exists/);
        const other = join(dir, 'other.gpkg');
        assert.throws(() => sortGeoPackage(path, other, { tables: ['nope'] }), /no feature table named nope/);
        assert.equal(existsSync(other), false, 'a failed run leaves nothing behind');
    });

    it('sorts only the tables asked for', () => {
        const only = join(dir, 'only.gpkg');
        const r = sortGeoPackage(path, only, { tables: ['spot'] });
        assert.deepEqual(r.map((x) => x.table), ['spot']);
        assert.ok(meanStep(only, 'area') > 5);
    });

    it('runs from the command line', () => {
        const bin = new URL('../bin/mapconductor-geopackage.mjs', import.meta.url).pathname;
        const out = execFileSync(process.execPath, [bin, 'check', target], { encoding: 'utf8' });
        assert.match(out, /area: 1600 rows, in spatial order/);
        const usage = (() => {
            try {
                execFileSync(process.execPath, [bin], { stdio: 'pipe' });
            } catch (error) {
                return error.status;
            }
        })();
        assert.equal(usage, 64);
    });
});

describe('checkGeoPackage on a table big enough to matter', () => {
    it('calls random order scattered and Hilbert order not', () => {
        const dir = mkdtempSync(join(tmpdir(), 'mc-gpkg-check-'));
        const path = join(dir, 'big.gpkg');
        const db = new DatabaseSync(path);
        db.exec(`CREATE TABLE gpkg_geometry_columns (table_name TEXT, column_name TEXT);
                 INSERT INTO gpkg_geometry_columns VALUES ('p', 'geom');
                 CREATE TABLE p (fid INTEGER PRIMARY KEY, geom BLOB, pad TEXT);`);
        const insert = db.prepare('INSERT INTO p VALUES (?, ?, ?)');
        const cells = [];
        for (let y = 0; y < 150; y++) for (let x = 0; x < 150; x++) cells.push({ x, y });
        db.exec('BEGIN');
        shuffled(cells).forEach((c, i) => insert.run(i + 1, gpb(pointWkb(c.x, c.y)), 'x'.repeat(200)));
        db.exec('COMMIT');
        db.close();
        assert.equal(checkGeoPackage(path)[0].scattered, true);
        const sorted = join(dir, 'sorted.gpkg');
        sortGeoPackage(path, sorted);
        const after = checkGeoPackage(sorted)[0];
        assert.equal(after.scattered, false, JSON.stringify(after));
    });
});

describe('geometryBox', () => {
    it('reads the header envelope, or walks the WKB when there is none', () => {
        assert.deepEqual(geometryBox(gpb(pointWkb(3, 4))), { minX: 3, maxX: 3, minY: 4, maxY: 4 });
        assert.deepEqual(geometryBox(gpb(squareWkb(1, 2))), { minX: 1, minY: 2, maxX: 1.5, maxY: 2.5 });
        const empty = gpb(pointWkb(0, 0));
        empty[3] |= 0x10;
        assert.equal(geometryBox(empty), null);
        assert.equal(geometryBox(new Uint8Array([1, 2, 3])), null);
    });

    it('reads multi-part and Z geometries', () => {
        // MULTIPOINT Z ((1 2 9), (5 -1 9)) in ISO WKB (type 1004)
        const part = (x, y) => {
            const b = Buffer.alloc(29);
            b[0] = 1;
            b.writeUInt32LE(1001, 1);
            b.writeDoubleLE(x, 5);
            b.writeDoubleLE(y, 13);
            b.writeDoubleLE(9, 21);
            return b;
        };
        const head = Buffer.alloc(9);
        head[0] = 1;
        head.writeUInt32LE(1004, 1);
        head.writeUInt32LE(2, 5);
        assert.deepEqual(geometryBox(gpb(Buffer.concat([head, part(1, 2), part(5, -1)]))), {
            minX: 1,
            minY: -1,
            maxX: 5,
            maxY: 2,
        });
    });
});
