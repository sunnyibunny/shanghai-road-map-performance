import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {gunzipSync, gzipSync} from 'node:zlib';
import {instrumentL8Worker} from './l8-worker.mjs';
import {instrumentHaloBundle} from './halo-probe.mjs';

const root = new URL('../', import.meta.url);
const overrides = {'bench/task-scenes.json':process.env.SHANGHAI_TASK_SCENES,
    'web/roads.json':process.env.SHANGHAI_STYLE,'web/tiling.json':process.env.SHANGHAI_TILING};
const asset = path => readFile(path.startsWith('generated/') && process.env.SHANGHAI_GENERATED ?
    join(process.env.SHANGHAI_GENERATED,path.slice('generated/'.length)) :
    overrides[path] ?? fileURLToPath(new URL(path, root)));
const manifest = new Set(JSON.parse(await asset('generated/tiles-manifest.json')));
const variants=new Map();
for(const key of ['filter','simplify','combined','grouped','grouped-width','grouped-filter','ordered','styled-ordered']){
    const files=await asset(`generated/variants/${key}/tiles-manifest.json`).then(JSON.parse).catch(error=>{
        if(error.code!=='ENOENT')throw error;
        return null;
    });
    if(files)variants.set(key,new Set(files));
}
const basemap = new Set(await asset('generated/basemap/manifest.json')
    .then(data => JSON.parse(data)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
    }));
const roadRaster = new Set(await asset('generated/experimental-road-raster/manifest.json')
    .then(data=>JSON.parse(data)).then(manifest=>Object.keys(manifest.files)).catch(error=>{
        if(error.code!=='ENOENT')throw error;
        return [];
    }));
const observations = new Map();
let bboxRoads;
let l8Worker;
let haloBundle;
const paths = {
    '/': ['web/index.html', 'text/html; charset=utf-8'],
    '/leaflet-baseline': ['web/leaflet-baseline.html','text/html; charset=utf-8'],
    '/leaflet-baseline.mjs': ['web/leaflet-baseline.mjs','text/javascript; charset=utf-8'],
    '/openlayers-baseline': ['web/openlayers-baseline.html','text/html; charset=utf-8'],
    '/openlayers-baseline.mjs': ['web/openlayers-baseline.mjs','text/javascript; charset=utf-8'],
    '/vendor/ol.js': ['web/vendor/ol.js','text/javascript; charset=utf-8'],
    '/vendor/ol.css': ['web/vendor/ol.css','text/css; charset=utf-8'],
    '/mapbox-baseline': ['web/mapbox-baseline.html','text/html; charset=utf-8'],
    '/mapbox-baseline.mjs': ['web/mapbox-baseline.mjs','text/javascript; charset=utf-8'],
    '/vendor/mapbox-gl-1.13.3.js': ['web/vendor/mapbox-gl-1.13.3.js','text/javascript; charset=utf-8'],
    '/vendor/mapbox-gl-1.13.3.css': ['web/vendor/mapbox-gl-1.13.3.css','text/css; charset=utf-8'],
    '/maplibre-v6-baseline': ['web/maplibre-v6-baseline.html','text/html; charset=utf-8'],
    '/maplibre-v6-preload': ['web/maplibre-v6-preload.html','text/html; charset=utf-8'],
    '/maplibre-v6-baseline.mjs': ['web/maplibre-v6-baseline.mjs','text/javascript; charset=utf-8'],
    '/road-memory-protocol.mjs': ['web/road-memory-protocol.mjs','text/javascript; charset=utf-8'],
    '/road-style.generated.mjs': ['web/road-style.generated.mjs','text/javascript; charset=utf-8'],
    '/vendor/maplibre-gl-6.22.0.mjs': ['web/vendor/maplibre-gl-6.22.0.mjs','text/javascript; charset=utf-8'],
    '/vendor/maplibre-gl-worker-6.22.0.mjs': ['web/vendor/maplibre-gl-worker-6.22.0.mjs','text/javascript; charset=utf-8'],
    '/vendor/maplibre-gl-6.22.0.css': ['web/vendor/maplibre-gl-6.22.0.css','text/css; charset=utf-8'],
    '/vendor/leaflet.js': ['web/vendor/leaflet.js','text/javascript; charset=utf-8'],
    '/vendor/leaflet.css': ['web/vendor/leaflet.css','text/css; charset=utf-8'],
    '/map.mjs': ['web/map.mjs', 'text/javascript; charset=utf-8'],
    '/predictive-prefetch.mjs': ['web/predictive-prefetch.mjs', 'text/javascript; charset=utf-8'],
    '/basemap.mjs': ['web/basemap.mjs', 'text/javascript; charset=utf-8'],
    '/resolution.mjs': ['web/resolution.mjs', 'text/javascript; charset=utf-8'],
    '/task-scenes.json': ['bench/task-scenes.json', 'application/json'],
    '/fonts/NotoSansSC.ttf': ['data/fonts/NotoSansSC.ttf', 'font/ttf'],
    '/fonts/subsets.json':['generated/fonts/manifest.json','application/json'],
    '/fonts/full.woff2':['generated/fonts/full.woff2','font/woff2'],
    '/fonts/overview.woff2':['generated/fonts/overview.woff2','font/woff2'],
    '/fonts/detail.woff2':['generated/fonts/detail.woff2','font/woff2'],
    '/roads.json': ['web/roads.json', 'application/json'],
    '/tiling.json': ['web/tiling.json', 'application/json'],
    '/scenes.json': ['bench/scenes.json', 'application/json'],
    '/vendor/maplibre.js': ['node_modules/maplibre-gl/dist/maplibre-gl.js', 'text/javascript'],
    '/vendor/maplibre.css': ['node_modules/maplibre-gl/dist/maplibre-gl.css', 'text/css'],
    '/data/roads.geojson': ['generated/roads.geojson.gz', 'application/geo+json', true]
};
const server = createServer(async (req, res) => {
    try {
        const url = new URL(req.url, 'http://localhost');
        const {pathname} = url;
        const run = url.searchParams.get('run');
        if (pathname === '/data/roads-bbox.geojson') {
            const requestStart=Date.now();
            const bounds = (url.searchParams.get('bbox') ?? '').split(',').map(Number);
            if (bounds.length !== 4 || !bounds.every(Number.isFinite) || bounds[0] > bounds[2] || bounds[1] > bounds[3]) {
                res.writeHead(400).end('Invalid bbox');
                return;
            }
            if (!bboxRoads) {
                const collection = JSON.parse(gunzipSync(await asset('generated/roads.geojson.gz')));
                const getBounds = coordinates => {
                    const result = [Infinity,Infinity,-Infinity,-Infinity];
                    const visit = value => {
                        if (typeof value[0] === 'number' && typeof value[1] === 'number') {
                            result[0]=Math.min(result[0],value[0]); result[1]=Math.min(result[1],value[1]);
                            result[2]=Math.max(result[2],value[0]); result[3]=Math.max(result[3],value[1]);
                        } else for (const child of value) visit(child);
                    };
                    visit(coordinates);
                    return result;
                };
                bboxRoads = collection.features.map(feature => ({feature,bounds:getBounds(feature.geometry.coordinates)}));
            }
            const features = bboxRoads.filter(({bounds:b}) =>
                b[0] <= bounds[2] && b[2] >= bounds[0] && b[1] <= bounds[3] && b[3] >= bounds[1])
                .map(({feature}) => feature);
            const body = gzipSync(JSON.stringify({type:'FeatureCollection',features}), {level:6});
            res.writeHead(200, {'Content-Type':'application/geo+json','Content-Length':body.length,
                'Content-Encoding':'gzip','Cache-Control':'no-store'});
            if (run) {
                if (!observations.has(run)) observations.set(run, []);
                const records=observations.get(run);
                const log=status=>records.push({pathname,category:'roads',requestStart,end:Date.now(),status,
                    payloadBytes:status==='finished'?body.length:null,headerBytes:Buffer.byteLength(res._header??'','latin1')});
                res.on('finish',()=>log('finished'));
                res.on('close',()=>{if(!res.writableFinished)log('aborted');});
            }
            res.end(body);
            return;
        }
        if(pathname==='/vendor/l8-worker.js'){
            l8Worker??=instrumentL8Worker((await asset('node_modules/maplibre-gl/dist/maplibre-gl-csp-worker-dev.js')).toString('utf8').replaceAll('\r\n','\n'));
            res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'}).end(l8Worker);
            return;
        }
        if (pathname === '/bench-network' && run) {
            const records = observations.get(run) ?? [];
            observations.delete(run);
            res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'});
            res.end(JSON.stringify(records));
            return;
        }
        const key = /^\/tiles\/(\d+\/\d+\/\d+\.pbf)$/.exec(pathname)?.[1];
        const roadRasterTile=/^\/road-raster\/(\d+\/\d+\/\d+\.png)$/.exec(pathname)?.[1];
        const variant=/^\/road-variants\/(filter|simplify|combined|grouped|grouped-width|grouped-filter|ordered|styled-ordered)\/(\d+\/\d+\/\d+\.pbf)$/.exec(pathname);
        if(variant&&!variants.has(variant[1])){res.writeHead(404).end();return;}
        const bg = /^\/basemap\/(\d+\/\d+\/\d+\.pbf)$/.exec(pathname)?.[1];
        const adminTile = /^\/experimental-admin\/(\d+\/\d+\/\d+\.pbf)$/.exec(pathname)?.[1];
        const fillTile = /^\/experimental-fills\/(13|14)\/(\d+)\/(\d+)\.png$/.exec(pathname);
        const fillTileHalf = /^\/experimental-fills-half\/(13|14)\/(\d+)\/(\d+)\.png$/.exec(pathname);
        const adminRasterTile = /^\/experimental-admin-raster(-half)?\/(dense|central)\/(13|14)\/(\d+)\/(\d+)\.png$/.exec(pathname);
        const adminRasterCompactTile = /^\/experimental-admin-raster-compact\/(dense|central)\/(13|14)\/(\d+)\/(\d+)\.png$/.exec(pathname);
        const adminRasterWebpTile = /^\/experimental-admin-raster-webp\/(dense|central)\/(13|14)\/(\d+)\/(\d+)\.webp$/.exec(pathname);
        const adminVectorTile = /^\/experimental-admin-vector\/(dense|central)\/(13|14)\/(\d+)\/(\d+)\.pbf$/.exec(pathname);
        const trimTile = /^\/experimental-trim\/((?:13|14)\/\d+\/\d+\.pbf)$/.exec(pathname)?.[1];
        const full = url.searchParams.get('context') === 'full';
        const haloProbe = full && url.searchParams.get('haloProbe') === '1';
        const category = key || roadRasterTile || variant || pathname === '/data/roads.geojson' ? 'roads' :
            bg || adminTile || fillTile || fillTileHalf || adminRasterTile || adminRasterCompactTile || adminRasterWebpTile ||
                adminVectorTile || trimTile ? 'background' : pathname.startsWith('/fonts/') ? 'glyph_font' : 'page';
        const route = variant ? [variants.get(variant[1]).has(variant[2])?
            `generated/variants/${variant[1]}/tiles/${variant[2]}.gz`:'generated/empty.pbf.gz',
            'application/vnd.mapbox-vector-tile',true] : key ? [manifest.has(key) ? `generated/tiles/${key}.gz` :
            'generated/empty.pbf.gz', 'application/vnd.mapbox-vector-tile', true] :
            adminTile ? [basemap.has(adminTile) ? `generated/experimental-admin/${adminTile}.gz` :
                'generated/empty.pbf.gz', 'application/vnd.mapbox-vector-tile',true] :
            bg ? [basemap.has(bg) ? `generated/basemap/tiles/${bg}.gz` :
                'generated/empty.pbf.gz', 'application/vnd.mapbox-vector-tile', true] :
            fillTile ? ['generated/experimental-fills/'+fillTile.slice(1).join('/')+'.png','image/png'] :
            fillTileHalf ? ['generated/experimental-fills-half/'+fillTileHalf.slice(1).join('/')+'.png','image/png'] :
            adminRasterTile ? ['generated/experimental-admin-raster'+(adminRasterTile[1]??'')+'/'+adminRasterTile.slice(2).join('/')+'.png','image/png'] :
            adminRasterCompactTile ? ['generated/experimental-admin-raster-compact/'+adminRasterCompactTile.slice(1).join('/')+'.png','image/png'] :
            adminRasterWebpTile ? ['generated/experimental-admin-raster-webp/'+adminRasterWebpTile.slice(1).join('/')+'.webp','image/webp'] :
            adminVectorTile ? ['generated/experimental-admin-vector/'+adminVectorTile.slice(1).join('/')+'.pbf.gz',
                'application/vnd.mapbox-vector-tile',true] :
            trimTile ? ['generated/experimental-trim/tiles/'+trimTile+'.gz','application/vnd.mapbox-vector-tile',true] :
            roadRasterTile ? [roadRaster.has(roadRasterTile)?
                `generated/experimental-road-raster/tiles/${roadRasterTile}`:
                'generated/experimental-road-raster/empty.png','image/png'] :
            Object.hasOwn(paths, pathname) ? paths[pathname] : null;
        if (!route) {
            res.writeHead(404).end();
            return;
        }
        const [file, type, compressed] = route;
        const requestStart = Date.now();
        let data = await asset(file).catch(error=>{
            if((fillTile||trimTile)&&error.code==='ENOENT')return null;
            throw error;
        });
        if(!data){res.writeHead(404).end();return;}
        if(pathname==='/vendor/maplibre.js'&&haloProbe){
            haloBundle??=Buffer.from(instrumentHaloBundle(data.toString('utf8')));
            data=haloBundle;
        }
        if (pathname === '/' && full && (run||haloProbe)) {
            const query = new URLSearchParams({context:'full',...(run&&{run})});
            data = Buffer.from(data.toString('utf8').replace(/"(\/vendor\/maplibre\.(?:js|css)|\/map\.mjs)"/g,
                (_, path) => {
                    const params = new URLSearchParams(query);
                    if(haloProbe&&path==='/vendor/maplibre.js')params.set('haloProbe','1');
                    return `"${path}?${params.toString().replaceAll('&','&amp;')}"`;
                }));
        }
        res.setHeader('Content-Type', type);
        res.setHeader('Content-Length', data.length);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        if (compressed) res.setHeader('Content-Encoding', 'gzip');
        if ((compressed || full || roadRasterTile) && run) {
            if (!observations.has(run)) observations.set(run, []);
            const records = observations.get(run);
            const log = status => records.push({pathname, ...(full && {category}), requestStart, end:Date.now(),
                status, payloadBytes:status === 'finished' ? data.length : null,
                headerBytes:Buffer.byteLength(res._header ?? '', 'latin1')});
            res.on('finish', () => log('finished'));
            res.on('close', () => { if (!res.writableFinished) log('aborted'); });
        }
        res.end(data);
    } catch (error) {
        console.error(error);
        res.writeHead(500).end();
    }
});
server.listen(Number(process.env.SHANGHAI_PORT ?? 4173), '127.0.0.1', () => {
    console.log(`http://127.0.0.1:${server.address().port}`);
});
