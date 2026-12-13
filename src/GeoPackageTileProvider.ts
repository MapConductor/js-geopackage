import type { GeoPackageTilePyramid, TileProvider, TileRequest } from '@mapconductor/js-sdk-core';

/**
 * Serves the image tiles of a GeoPackage tile table through the local tile
 * server.
 *
 * The tile goes out as it is stored -- PNG, JPEG or WebP -- so nothing is
 * decoded or drawn here. Where the table has no tile the provider returns
 * null, which the server answers with a transparent tile; a read that failed
 * is thrown, which the server answers with 503 so the map asks again.
 *
 * js-pmtiles' `PMTilesTileProvider` is the same class for PMTiles, and
 * android-geopackage's `GeoPackageTileProvider` the same class on Android.
 */
export class GeoPackageTileProvider implements TileProvider {
    private constructor(
        /** The tile table the tiles are read from. */
        readonly pyramid: GeoPackageTilePyramid,
    ) {}

    /**
     * A provider for `pyramid`.
     *
     * @throws when the table holds vector tiles, which have no images to show
     */
    static create(pyramid: GeoPackageTilePyramid): GeoPackageTileProvider {
        if (pyramid.format === 'mvt') {
            throw new Error(
                `${pyramid.content.tableName} holds vector tiles, which have no images to show; draw it with VectorTileLayer`,
            );
        }
        return new GeoPackageTileProvider(pyramid);
    }

    /**
     * @param signal aborted when the map stops waiting. Reads already under
     *   way are shared with other tiles and finish anyway; the lookup stops
     *   before its next page.
     */
    async renderTile(request: TileRequest, signal?: AbortSignal): Promise<Uint8Array | null> {
        const { z, x, y } = request;
        return this.pyramid.getTile(z, x, y, signal);
    }
}
