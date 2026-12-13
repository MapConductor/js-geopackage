import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BytesSource, GeoPackage } from '@mapconductor/js-sdk-core';
import { buildEntries } from './support/build.mjs';

// An image table's tiles go out as stored; a vector table is refused; a spot
// with no tile is null (the server's transparent tile) and a failed read
// throws (the server's 503) -- and the next read after a failure reads again.
const { provider: providerModule } = await buildEntries('provider-tests', {
    provider: 'src/GeoPackageTileProvider.ts',
});
const { GeoPackageTileProvider } = providerModule;

const HALF = 20037508.342789244;

/** A GoogleMapsCompatible GeoPackage with one tile table, written with SQLite itself. */
function writeGeoPackage(tiles) {
    const dir = mkdtempSync(join(tmpdir(), 'mc-gpkg-'));
    const path = join(dir, 't.gpkg');
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE gpkg_spatial_ref_sys (srs_name TEXT NOT NULL, srs_id INTEGER NOT NULL PRIMARY KEY,
        organization TEXT NOT NULL, organization_coordsys_id INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT);
      INSERT INTO gpkg_spatial_ref_sys VALUES ('WGS 84 / Pseudo-Mercator', 3857, 'EPSG', 3857, 'PROJCS[]', NULL);
      CREATE TABLE gpkg_contents (table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL, identifier TEXT UNIQUE,
        description TEXT DEFAULT '', min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE, srs_id INTEGER);
      INSERT INTO gpkg_contents (table_name, data_type, srs_id) VALUES ('t', 'tiles', 3857);
      CREATE TABLE gpkg_tile_matrix_set (table_name TEXT NOT NULL PRIMARY KEY, srs_id INTEGER NOT NULL,
        min_x DOUBLE NOT NULL, min_y DOUBLE NOT NULL, max_x DOUBLE NOT NULL, max_y DOUBLE NOT NULL);
      INSERT INTO gpkg_tile_matrix_set VALUES ('t', 3857, ${-HALF}, ${-HALF}, ${HALF}, ${HALF});
      CREATE TABLE gpkg_tile_matrix (table_name TEXT NOT NULL, zoom_level INTEGER NOT NULL, matrix_width INTEGER NOT NULL,
        matrix_height INTEGER NOT NULL, tile_width INTEGER NOT NULL, tile_height INTEGER NOT NULL,
        pixel_x_size DOUBLE NOT NULL, pixel_y_size DOUBLE NOT NULL, CONSTRAINT pk_ttm PRIMARY KEY (table_name, zoom_level));
      CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, zoom_level INTEGER NOT NULL, tile_column INTEGER NOT NULL,
        tile_row INTEGER NOT NULL, tile_data BLOB NOT NULL, UNIQUE (zoom_level, tile_column, tile_row));`);
    for (let z = 0; z <= 2; z++) {
        const pixel = (2 * HALF) / 256 / 2 ** z;
        db.prepare(`INSERT INTO gpkg_tile_matrix VALUES ('t', ?, ?, ?, 256, 256, ?, ?)`).run(z, 2 ** z, 2 ** z, pixel, pixel);
    }
    const insert = db.prepare('INSERT INTO t (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)');
    for (const { z, x, y, bytes } of tiles) insert.run(z, x, y, bytes);
    db.close();
    const bytes = new Uint8Array(readFileSync(path));
    rmSync(dir, { recursive: true, force: true });
    return bytes;
}

const png = (n) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

/** Fails the reads while `failing` is set, as a dropped connection would. */
class FlakySource extends BytesSource {
    failing = false;
    async read(offset, length) {
        if (this.failing) throw new Error('network down');
        return super.read(offset, length);
    }
}

describe('GeoPackageTileProvider', () => {
    it('serves an image tile as stored, and null where there is none', async () => {
        const bytes = writeGeoPackage([
            { z: 0, x: 0, y: 0, bytes: png(1) },
            { z: 2, x: 3, y: 1, bytes: png(2) },
        ]);
        const pyramid = await (await GeoPackage.open(new BytesSource(bytes))).tilePyramid();
        const provider = GeoPackageTileProvider.create(pyramid);
        assert.deepEqual(await provider.renderTile({ z: 0, x: 0, y: 0 }), png(1));
        assert.deepEqual(await provider.renderTile({ z: 2, x: 3, y: 1 }), png(2));
        assert.equal(await provider.renderTile({ z: 2, x: 1, y: 3 }), null);
        assert.equal(await provider.renderTile({ z: 7, x: 0, y: 0 }), null);
    });

    it('refuses a table of vector tiles', async () => {
        const bytes = writeGeoPackage([{ z: 0, x: 0, y: 0, bytes: Uint8Array.from([0x1a, 0x00]) }]);
        const pyramid = await (await GeoPackage.open(new BytesSource(bytes))).tilePyramid();
        assert.throws(() => GeoPackageTileProvider.create(pyramid), /vector tiles.*VectorTileLayer/);
    });

    it('throws when a read fails, and reads afresh on the next request', async () => {
        const tiles = [];
        // Enough tiles that the one asked for is not on a page read at open.
        for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) tiles.push({ z: 2, x, y, bytes: new Uint8Array(3000).fill(x * 4 + y) });
        const source = new FlakySource(writeGeoPackage(tiles));
        const geoPackage = await GeoPackage.open(source, { readAheadBytes: 4096, cacheBytes: 0 });
        const provider = GeoPackageTileProvider.create(await geoPackage.tilePyramid());
        source.failing = true;
        await assert.rejects(provider.renderTile({ z: 2, x: 3, y: 3 }), /network down/);
        source.failing = false;
        const tile = await provider.renderTile({ z: 2, x: 3, y: 3 });
        assert.equal(tile[0], 15);
    });
});
