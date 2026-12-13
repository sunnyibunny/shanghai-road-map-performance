export const backgroundSource = origin => ({
    type:'vector', tiles:[origin+'/basemap/{z}/{x}/{y}.pbf'], minzoom:8,maxzoom:14
});
const layer = (id,type,kind,options={}) => ({
    id,type,source:'reference','source-layer':'reference',
    filter:['==',['get','kind'],kind], ...options
});
const kind = value => ['==',['get','kind'],value];
const large = (k,size) => ['all',kind(k),['>=',['get','area_m2'],size]];
const aquatic = {'fill-color':'#badbe9'};
const greenery = {'fill-color':'#cfe6ca'};
export const belowRoads = [
    layer('admin-land','fill','admin',{filter:['all',kind('admin'),['==',['get','level'],6]],
        paint:{'fill-color':'#f7f2e7','fill-opacity':0.48}}),
    layer('open-water','fill','water',{maxzoom:12,filter:large('water',45000),paint:aquatic}),
    layer('local-water','fill','water',{minzoom:12,paint:aquatic}),
    layer('parks','fill','green',{maxzoom:12,filter:large('green',45000),paint:greenery}),
    layer('local-green','fill','green',{minzoom:12,paint:greenery}),
    layer('main-waterway','line','waterway',{filter:['all',kind('waterway'),['==',['get','rank'],0]],
        paint:{'line-color':'#82b8ce','line-opacity':0.72,'line-width':['interpolate',['linear'],['zoom'],8,0.65,14,1.3]}}),
    layer('minor-waterway','line','waterway',{minzoom:12,filter:['all',kind('waterway'),['==',['get','rank'],1]],
        paint:{'line-color':'#8fc1d3','line-width':0.8}})
];
const names = (id,k,minzoom,filter,size,ink) => layer(id,'symbol',k,{
    minzoom,filter:['all',kind(k),['!=',['get','name'],''],...filter],
    layout:{'text-font':['Shanghai Noto'],'text-field':['get','name'],'text-size':size,
        'text-max-width':9,'text-padding':5},
    paint:{'text-color':ink,'text-halo-color':'#f9faf7','text-halo-width':1.2}
});
const poiColor = ['match',['get','category'],'metro','#3972a0','hospital','#b04f57','school','#886a40','#7664a3'];
export const aboveRoads = [
    layer('district-outline','line','admin',{filter:['all',kind('admin'),['==',['get','level'],6]],
        paint:{'line-color':'#796e91','line-width':1,'line-dasharray':[4,3],'line-opacity':0.65}}),
    layer('local-admin','line','admin',{minzoom:11,filter:['all',kind('admin'),['==',['get','level'],8]],
        paint:{'line-color':'#877b91','line-width':0.7,'line-dasharray':[3,4],'line-opacity':0.52}}),
    layer('facilities','circle','poi',{minzoom:12.75,paint:{'circle-radius':2.65,
        'circle-color':poiColor,'circle-stroke-width':0.6,'circle-stroke-color':'#ffffff'}})
];
export const labels = [
    names('town-name','place',8,[['<=',['get','rank'],1]],13,'#343c53'),
    names('local-name','place',12,[['==',['get','rank'],2]],11,'#39495b'),
    names('facility-name','poi',13,[],11,poiColor),
    {...names('river-name','waterway',11,[['==',['get','rank'],0]],11,'#346582'),
        layout:{'symbol-placement':'line','symbol-spacing':380,'text-font':['Shanghai Noto'],
            'text-field':['get','name'],'text-size':11,'text-max-angle':30}}
];
