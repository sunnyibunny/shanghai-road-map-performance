import {createGzip} from 'node:zlib';
import {createWriteStream} from 'node:fs';
import {once} from 'node:events';

export const softwareArgs = ['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader'];

export async function inspectRenderer(page) {
    return page.evaluate(() => {
        const gl = window.experiment.map.painter.context.gl;
        const debug = gl.getExtension('WEBGL_debug_renderer_info');
        return {renderer:debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),
            vendor:debug && gl.getParameter(debug.UNMASKED_VENDOR_WEBGL),
            version:gl.getParameter(gl.VERSION), attributes:gl.getContextAttributes(),
            context_lost:gl.isContextLost()};
    });
}

export function verifyRenderer(info, backend) {
    const renderer = info?.renderer ?? '';
    const software = /SwiftShader|llvmpipe|softpipe|WARP|software|Microsoft Basic/i;
    const ok = backend === 'software' ? /SwiftShader/i.test(renderer) :
        !software.test(renderer) && /Intel|NVIDIA|Radeon|AMD/i.test(renderer);
    if (!ok || info?.context_lost) throw new Error(`Unexpected ${backend} WebGL renderer: ${renderer || 'unavailable'}`);
}

export async function saveTrace(cdp, path) {
    const completed = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.end');
    const {stream} = await completed;
    const compressed = createGzip();
    const output = createWriteStream(path);
    compressed.pipe(output);
    while (true) {
        const part = await cdp.send('IO.read', {handle:stream, size:262144});
        if (!compressed.write(Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8'))) {
            await once(compressed, 'drain');
        }
        if (part.eof) break;
    }
    compressed.end();
    await once(output, 'finish');
    await cdp.send('IO.close', {handle:stream});
}

