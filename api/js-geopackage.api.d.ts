import { TileProvider, GeoPackageTilePyramid, TileRequest } from '@mapconductor/js-sdk-core';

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
declare class GeoPackageTileProvider implements TileProvider {
    /** The tile table the tiles are read from. */
    readonly pyramid: GeoPackageTilePyramid;
    private constructor();
    /**
     * A provider for `pyramid`.
     *
     * @throws when the table holds vector tiles, which have no images to show
     */
    static create(pyramid: GeoPackageTilePyramid): GeoPackageTileProvider;
    /**
     * @param signal aborted when the map stops waiting. Reads already under
     *   way are shared with other tiles and finish anyway; the lookup stops
     *   before its next page.
     */
    renderTile(request: TileRequest, signal?: AbortSignal): Promise<Uint8Array | null>;
}

/**
 * A GeoPackage tile table opened for a raster layer, with what the layer
 * needs to know about it. The UI bindings' `GeoPackageRasterLayer` (React,
 * Vue) open a file the same way through this.
 */
declare class OpenedGeoPackage {
    readonly provider: GeoPackageTileProvider;
    readonly tileSize: number;
    readonly attribution: string | null;
    readonly routeId: string;
    private constructor();
    get minZoom(): number;
    get maxZoom(): number;
    /**
     * @param table the tile table to show; left out, the first one in
     *   `gpkg_contents`
     * @param tileSize the tiles' width in pixels; left out, the table's own
     *   `tile_width`
     * @throws when the file is not a GeoPackage, has no such tile table, or
     *   its tiles are vector tiles or not in Web Mercator
     */
    static open(url: string, headers: Record<string, string>, table: string | undefined, tileSize: number | undefined, attribution: string | undefined): Promise<OpenedGeoPackage>;
}

export { GeoPackageTileProvider, OpenedGeoPackage };
