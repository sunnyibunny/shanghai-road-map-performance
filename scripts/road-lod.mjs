const key = coords => coords.join(',');
const project = ([lon,lat]) => [lon/360,Math.asinh(Math.tan(lat*Math.PI/180))/(2*Math.PI)];
function distance2(p,a,b){
    const dx=b[0]-a[0],dy=b[1]-a[1];
    const length=dx*dx+dy*dy;
    const t=length?Math.min(1,Math.max(0,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/length)):0;
    return (p[0]-a[0]-t*dx)**2+(p[1]-a[1]-t*dy)**2;
}

export function roadLod(collection,protectedIds){
    const visited=new Set(),shared=new Set();
    for(const f of collection.features)for(const point of f.geometry.coordinates){
        const k=key(point);
        if(visited.has(k))shared.add(k);
        else visited.add(k);
    }
    return (features,zoom,error)=>{
        const scale=512*2**(zoom+1);
        const limit2=(error/scale)**2;
        let max2=0,removed=0,protectedWays=0,anchors=0;
        const result=features.map(f=>{
            const coords=f.geometry.coordinates;
            if(protectedIds.has(f.id)){protectedWays++;return f;}
            if(coords.length<3)return f;
            const projected=coords.map(project);
            const keep=new Uint8Array(coords.length);
            const stack=[];
            let last=0;
            keep[0]=1;
            for(let i=1;i<coords.length;i++){
                if(i!==coords.length-1&&!shared.has(key(coords[i])))continue;
                keep[i]=1;
                if(i<coords.length-1)anchors++;
                if(i-last>1)stack.push([last,i]);
                last=i;
            }
            while(stack.length){
                const [left,right]=stack.pop();
                let max=0,furthest=left;
                for(let i=left+1;i<right;i++){
                    const d=distance2(projected[i],projected[left],projected[right]);
                    if(d>max){max=d;furthest=i;}
                }
                if(max>limit2){
                    keep[furthest]=1;
                    if(furthest-left>1)stack.push([left,furthest]);
                    if(right-furthest>1)stack.push([furthest,right]);
                }else max2=Math.max(max2,max);
            }
            const points=coords.filter((_,i)=>keep[i]);
            removed+=coords.length-points.length;
            return {...f,geometry:{...f.geometry,coordinates:points}};
        });
        return {features:result,stats:{removed,protectedWays,anchors,maxCssPx:Math.sqrt(max2)*scale,budgetCssPx:error}};
    };
}
