// Scoped to the exact production bundle in the lockfile. A changed anchor fails closed.
function replaceOnce(text,anchor,replacement){
    const start=text.indexOf(anchor);
    if(start<0||text.indexOf(anchor,start+anchor.length)>=0)
        throw new Error('MapLibre halo probe anchor changed: '+anchor.slice(0,60));
    return text.slice(0,start)+replacement+text.slice(start+anchor.length);
}

export function instrumentHaloBundle(bundle){
    const anchor='symbolSDF:kt("';
    const start=bundle.indexOf(anchor)+anchor.length;
    const end=bundle.indexOf('","in vec4 a_pos_offset;',start);
    if(start<anchor.length||end<start)throw new Error('MapLibre symbolSDF shader not found');
    let shader=bundle.slice(start,end);
    shader=replaceOnce(shader,'uniform bool u_is_halo;','uniform int u_is_halo;');
    const conditions=shader.match(/if \(u_is_halo\)/g);
    if(conditions?.length!==2)throw new Error('Unexpected MapLibre symbolSDF halo branches');
    shader=shader.replaceAll('if (u_is_halo)','if (u_is_halo == 1)');
    const fill='fragColor=color*(alpha*opacity*fade_opacity);';
    shader=replaceOnce(shader,fill,fill+[
        'if (u_is_halo == 2) {',
        '    highp float halo_gamma=(halo_blur*1.19/SDF_PX+EDGE_GAMMA)/(fontScale*u_gamma_scale)*gamma_scale;',
        '    lowp float halo_inner=inner_edge+halo_gamma;',
        '    lowp float halo_edge=(6.0-halo_width/fontScale)/SDF_PX;',
        '    highp float halo_alpha=min(smoothstep(halo_edge-halo_gamma,halo_edge+halo_gamma,dist),',
        '        1.0-smoothstep(halo_inner-halo_gamma,halo_inner+halo_gamma,dist));',
        '    fragColor+=halo_color*(halo_alpha*opacity*fade_opacity)*(1.0-fragColor.a);',
        '}',
    ].join(' '));
    bundle=bundle.slice(0,start)+shader+bundle.slice(end);
    const draw='i.hasHalo&&(r.u_is_halo=1,gr(i.buffers,t.segments,a,e,i.program,T,u,d,r,i.projectionData,t.terrainData)),r.u_is_halo=0;';
    const condition='i.hasHalo&&a.id==="local-name"&&location.search.includes("haloMode=combined")';
    return replaceOnce(bundle,draw,'if('+condition+'){r.u_is_halo=2;}else{'+draw+'}');
}
