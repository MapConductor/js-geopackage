import { GeoPackage } from '@mapconductor/js-sdk-core';
import { GeoPackageTileProvider } from './GeoPackageTileProvider';

/**
 * A GeoPackage tile table opened for a raster layer, with what the layer
 * needs to know about it. The UI bindings' `GeoPackageRasterLayer` (React,
 * Vue) open a file the same way through this.
 */
export class OpenedGeoPackage {
    readonly routeId = `geopackage-${Math.random().toString(36).slice(2, 10)}`;

    private constructor(
        readonly provider: GeoPackageTileProvider,
        readonly tileSize: number,
        readonly attribution: string | null,
    ) {}

    get minZoom(): number {
        return this.provider.pyramid.minZoom;
    }

    get maxZoom(): number {
        return this.provider.pyramid.maxZoom;
    }

    /**
     * @param table the tile table to show; left out, the first one in
     *   `gpkg_contents`
     * @param tileSize the tiles' width in pixels; left out, the table's own
     *   `tile_width`
     * @throws when the file is not a GeoPackage, has no such tile table, or
     *   its tiles are vector tiles or not in Web Mercator
     */
    static async open(
        url: string,
        headers: Record<string, string>,
        table: string | undefined,
        tileSize: number | undefined,
        attribution: string | undefined,
    ): Promise<OpenedGeoPackage> {
        const geoPackage = await GeoPackage.open(url, { headers });
        const pyramid = await geoPackage.tilePyramid(table);
        const provider = GeoPackageTileProvider.create(pyramid);
        return new OpenedGeoPackage(provider, tileSize ?? pyramid.tileSize, attribution ?? null);
    }
}
