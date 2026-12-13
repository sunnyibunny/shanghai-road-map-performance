import {mkdirSync, readFileSync, writeFileSync, existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {VectorTile, classifyRings} from '@mapbox/vector-tile';
import Pbf from 'pbf';

const root=process.argv[2]??'results/fpga-raster';
const source='generated/basemap/tiles';
const {routes,views}=JSON.parse(readFileSync('bench/task-scenes.json','utf8'));
const width=64, extent=8192, step=extent/width, maxEdges=1024;
const digest=data=>createHash('sha256').update(data).digest('hex');
const fixtures=[];
mkdirSync(root,{recursive:true});

function edgesFor(polygons){
    const result=[];
    for(const poly of polygons){
        const start=result.length;
        for(const ring of poly)for(let i=0;i<ring.length;i++){
            let a=ring[i], b=ring[(i+1)%ring.length];
            if(a.y===b.y)continue;
            if(a.y>b.y)[a,b]=[b,a];
            result.push({x:a.x,y:a.y,dx:b.x-a.x,dy:b.y-a.y,last:0});
        }
        if(result.length>start)result.at(-1).last=1;
    }
    return result;
}

function maskFor(polygons){
    const bits=[];
    for(let row=0;row<width;row++)for(let col=0;col<width;col++){
        const x=(col+.5)*step,y=(row+.5)*step;
        const covered=polygons.some(poly=>{
            let crossed=false;
            for(const ring of poly)for(let i=0;i<ring.length;i++){
                const a=ring[i],b=ring[(i+1)%ring.length];
                if((a.y>y)===(b.y>y))continue;
                // Independent host oracle uses the intersection coordinate.
                if(a.x+(y-a.y)*(b.x-a.x)/(b.y-a.y)>x)crossed=!crossed;
            }
            return crossed;
        });
        bits.push(Number(covered));
    }
    return bits;
}

function save(record,polygons,edges,bits){
    if(!edges.length||edges.length>maxEdges)throw new Error('Unsupported edge count: '+edges.length);
    const lines=edges.map(({x,y,dx,dy,last})=>{
        const fields=[dy,dx,y,x];
        if(fields.some(value=>!Number.isInteger(value)||value< -16384||value>16383)){
            throw new Error('Edge outside signed 15-bit contract');
        }
        return fields.reduce((word,v)=>(word<<15n)|BigInt(v&0x7fff),BigInt(last)).toString(16);
    });
    writeFileSync(root+'/'+record.name+'.edges.hex',lines.join('\n')+'\n');
    writeFileSync(root+'/'+record.name+'.bits.hex',bits.join('\n')+'\n');
    fixtures.push({...record,polygons:polygons.length,edges:edges.length,covered:bits.reduce((a,b)=>a+b,0),
        width,edgeHash:digest(lines.join('\n')+'\n'),maskHash:digest(bits.join('\n')+'\n')});
}

for(const [route,z] of [['dense',13],['central',14]]){
    const n=2**z;
    const candidates=new Set();
    for(const key of routes[route].slice(route==='central'?1:0)){
        const [lng,lat]=views[key].center;
        const x=Math.floor((lng+180)/360*n), y=Math.floor((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)*n/2);
        for(let i=x-3;i<=x+3;i++)for(let j=y-3;j<=y+3;j++)candidates.add(z+'/'+i+'/'+j);
    }
    const mixed=[];
    for(const tile of [...candidates].sort()){
        const pathname=source+'/'+tile+'.pbf.gz';
        if(!existsSync(pathname))continue;
        const gzip=readFileSync(pathname);
        const layer=new VectorTile(new Pbf(gunzipSync(gzip))).layers.reference;
        if(!layer||layer.extent!==extent)continue;
        const polygons=[];
        for(let i=0;i<layer.length;i++){
            const f=layer.feature(i);
            if(f.type===3&&f.properties.kind==='admin'&&f.properties.level===6){
                polygons.push(...classifyRings(f.loadGeometry()));
            }
        }
        const edges=edgesFor(polygons);
        if(!edges.length||edges.length>maxEdges)continue;
        const bits=maskFor(polygons),covered=bits.reduce((a,b)=>a+b,0);
        if(covered>64&&covered<bits.length-64)mixed.push({tile,gzip,polygons,edges,bits});
    }
    if(mixed.length<2)throw new Error('Not enough mixed Shanghai tiles: '+route);
    // Select two different geometries by edge count within the fixed route window.
    mixed.sort((a,b)=>a.edges.length-b.edges.length||a.tile.localeCompare(b.tile));
    for(const [i,f] of [mixed[0],mixed.at(-1)].entries()){
        save({name:route+'-'+(i+1),kind:'shanghai-mvt',tile:f.tile,inputSha256:digest(f.gzip)},
            f.polygons,f.edges,f.bits);
    }
}

const ring=points=>points.map(([x,y])=>({x,y}));
const holeAndOverlap=[
    [ring([[-256,64],[8100,777],[7680,8070],[-256,8060]]),
        ring([[1600,1700],[5100,1700],[5400,5400],[1510,5400]])],
    [ring([[4000,3500],[7000,3500],[7000,6500],[4000,6500]])]
];
save({name:'hole-overlap',kind:'synthetic-boundary'},holeAndOverlap,edgesFor(holeAndOverlap),maskFor(holeAndOverlap));
writeFileSync(root+'/fixtures.json',JSON.stringify(fixtures,null,2)+'\n');
