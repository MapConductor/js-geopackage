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

## Putting feature tables in spatial order

A map reads a GeoPackage over HTTP Range a block at a time and wants the features of one small
area at once. SQLite keeps a table's rows in feature-id order, so in a file whose ids follow the
order the data was collected in, every feature of a tile is in a block of its own: on 2.5 million
buildings (650 MB), a screen of twelve z16 tiles took 4,703 requests and 300 MB, against 52
requests and 3.3 MB once the same rows were in spatial order.

The package has a command for this (Node 22.13 or later, nothing else needed):

```shell
npx @mapconductor/js-geopackage check data.gpkg            # in order, or scattered (exit code 2)
npx @mapconductor/js-geopackage sort data.gpkg sorted.gpkg  # a copy with the rows in order
```

`sort` numbers each feature table's rows again along a Hilbert curve through the features' box
centres, rebuilds the table's R-tree in that order, and writes the file out with `VACUUM`; the
source is not changed. **Feature ids change.** References to them inside the file
(`gpkg_metadata_reference`) are carried over; a table that something else refers to (a foreign
key, the related tables extension) is left as it is. `--tables a,b` sorts only those tables.
