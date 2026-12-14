#!/usr/bin/env node
// mapconductor-geopackage check <file.gpkg>
// mapconductor-geopackage sort <in.gpkg> <out.gpkg> [--tables a,b]

// node:sqlite says it is experimental on some Node versions; that is not news here.
const emit = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
    if (String(warning).includes('SQLite')) return;
    emit.call(process, warning, ...rest);
};

const USAGE = `usage:
  mapconductor-geopackage check <file.gpkg>
      says whether each feature table is in spatial order
  mapconductor-geopackage sort <in.gpkg> <out.gpkg> [--tables a,b]
      writes a copy with the feature tables' rows in spatial order
      (feature ids are numbered again; <in.gpkg> is not changed)`;

async function main(argv) {
    const { checkGeoPackage, sortGeoPackage } = await import('../tool/spatialOrder.mjs');
    const [command, ...rest] = argv;
    if (command === 'check' && rest.length === 1) {
        const results = checkGeoPackage(rest[0]);
        for (const result of results) console.log(describe(result));
        return results.some((result) => result.scattered) ? 2 : 0;
    }
    if (command === 'sort' && (rest.length === 2 || (rest.length === 4 && rest[2] === '--tables'))) {
        const tables = rest[3]?.split(',').filter(Boolean);
        const started = Date.now();
        const results = sortGeoPackage(rest[0], rest[1], { tables });
        for (const result of results) {
            if (result.skipped) console.log(`${result.table}: left as it is, ${result.skipped}`);
            else if (result.unchanged) console.log(`${result.table}: ${result.sorted} rows, already in order`);
            else console.log(`${result.table}: ${result.sorted} rows put in spatial order`);
        }
        console.log(`wrote ${rest[1]} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        for (const result of checkGeoPackage(rest[1])) console.log(describe(result));
        return 0;
    }
    console.error(USAGE);
    return 64;
}

function describe(result) {
    if (result.reason) return `${result.table}: cannot tell, ${result.reason}`;
    if (result.rows === 0) return `${result.table}: empty`;
    const verdict = result.scattered ? 'SCATTERED -- run `sort` on it' : 'in spatial order';
    return (
        `${result.table}: ${result.rows} rows, ${verdict}` +
        ` (${result.blocksPerWindow} reads of 64 KB per 1000 neighbouring features; about ${result.bestBlocks} in order)`
    );
}

main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
        console.error(`mapconductor-geopackage: ${error.message}`);
        process.exit(1);
    },
);
