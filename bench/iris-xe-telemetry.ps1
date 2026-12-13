param([int]$Samples=1,[int]$SpacingMs=250)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class IrisProbe {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct DisplayAdapter {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string DeviceName;
        public uint Handle, LuidLow, LuidHigh, Source;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Query {
        public uint Handle, Type;
        public IntPtr Data;
        public uint Bytes;
    }
    [DllImport("gdi32.dll")] static extern int D3DKMTOpenAdapterFromGdiDisplayName(ref DisplayAdapter value);
    [DllImport("gdi32.dll")] static extern int D3DKMTCloseAdapter(ref uint handle);
    [DllImport("gdi32.dll")] static extern int D3DKMTQueryAdapterInfo(ref Query query);

    static IntPtr Read(uint adapter, uint kind, int bytes) {
        IntPtr memory=Marshal.AllocHGlobal(bytes);
        Marshal.Copy(new byte[bytes],0,memory,bytes);
        var query=new Query { Handle=adapter, Type=kind, Data=memory, Bytes=(uint)bytes };
        if(D3DKMTQueryAdapterInfo(ref query)==0) return memory;
        Marshal.FreeHGlobal(memory);
        return IntPtr.Zero;
    }
    public class Sample {
        public string Display;
        public long? CoreHz, MemoryHz;
        public double? TemperatureC, ReportedPowerPercent;
    }
    public static Sample ReadIntel() {
        for(int output=1;output<=8;output++){
            var adapter=new DisplayAdapter { DeviceName=@"\\.\DISPLAY"+output };
            if(D3DKMTOpenAdapterFromGdiDisplayName(ref adapter)!=0) continue;
            try {
                // Physical adapter zero, vendor and device IDs.
                IntPtr ids=Read(adapter.Handle,31,28);
                if(ids==IntPtr.Zero)continue;
                bool isIris;
                try { isIris=Marshal.ReadInt32(ids,4)==0x8086&&Marshal.ReadInt32(ids,8)==0x46a6; }
                finally { Marshal.FreeHGlobal(ids); }
                if(!isIris)continue;
                var result=new Sample { Display=adapter.DeviceName };
                IntPtr node=Read(adapter.Handle,61,64);
                if(node!=IntPtr.Zero){
                    try { result.CoreHz=Marshal.ReadInt64(node,8); }
                    finally { Marshal.FreeHGlobal(node); }
                }
                IntPtr chip=Read(adapter.Handle,62,64);
                if(chip!=IntPtr.Zero){
                    try {
                        result.MemoryHz=Marshal.ReadInt64(chip,8);
                        result.ReportedPowerPercent=Marshal.ReadInt32(chip,52)/10.0;
                        result.TemperatureC=Marshal.ReadInt32(chip,56)/10.0;
                    }
                    finally { Marshal.FreeHGlobal(chip); }
                }
                return result;
            }finally{ D3DKMTCloseAdapter(ref adapter.Handle); }
        }
        return null;
    }
}
'@
for($i=0;$i -lt $Samples;$i++){
    @{utc=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); sensor=[IrisProbe]::ReadIntel()} |
        ConvertTo-Json -Compress -Depth 4
    if($i+1 -lt $Samples){Start-Sleep -Milliseconds $SpacingMs}
}
