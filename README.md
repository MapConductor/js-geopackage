# @mapconductor/js-geopackage

The framework-independent half of MapConductor's [GeoPackage](https://www.geopackage.org/) raster
support: `GeoPackageTileProvider` (a tile table's images served through the local tile server) and
`OpenedGeoPackage` (opens a file for a raster layer: tile provider, tile size, zoom range, credit).
The reader itself is `GeoPackage` in `@mapconductor/js-sdk-core`, on top of its own read-only
SQLite reader (`SqliteDatabase`) -- no WebAssembly, no third-party code.

UI bindings add only the `GeoPackageRasterLayer` component: `@mapconductor/react-geopackage` and
`@mapconductor/vue-geopackage`. Apps do not install this directly; it comes with the binding package.

Feature tables are not handled here: `VectorTileLayer` reads them from a `geopackage://` source,
through `GeoPackageVectorTiles` in `@mapconductor/js-sdk-core`.

```shell
npm run build
npm test        # node:test, builds src/ with tsup on the fly
```
