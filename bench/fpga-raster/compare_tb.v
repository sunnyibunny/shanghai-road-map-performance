`timescale 1ns/1ps
module compare_tb;
    parameter LANES=1;
    parameter PIPELINED=0;
    reg clk=0;
    always #5 clk=~clk;
    reg reset=1, load_we=0, start=0, ready=1;
    reg [9:0] load_addr;
    reg [60:0] load_edge;
    reg [10:0] edge_count;
    wire busy, valid;
    wire [5:0] col, row;
    wire [LANES-1:0] mask;
    raster #(.LANES(LANES),.PIPELINED(PIPELINED)) dut(clk,reset,load_we,load_addr,load_edge,start,edge_count,
        busy,ready,valid,col,row,mask);

    reg [60:0] edges [0:1023];
    reg expected [0:4095];
    reg [4095:0] edge_file, mask_file;
    integer edge_total, stalls, cycles, pixels, held_at, i;
    reg [LANES-1:0] held_mask;
    initial begin
        if(!$value$plusargs("edges=%s",edge_file)||!$value$plusargs("mask=%s",mask_file)||
            !$value$plusargs("count=%d",edge_total)) $fatal(1,"Missing fixture parameters");
        if(!$value$plusargs("stall=%d",stalls))stalls=0;
        $readmemh(edge_file,edges,0,edge_total-1);
        $readmemh(mask_file,expected);
        @(negedge clk); reset=0;
        for(i=0;i<edge_total;i=i+1)begin
            load_we=1; load_addr=i; load_edge=edges[i];
            @(negedge clk);
        end
        load_we=0;
        edge_count=edge_total; start=1;
        @(negedge clk); start=0;
        cycles=0; pixels=0; held_at=-1;
        while(busy)begin
            ready=!(stalls&&valid&&pixels%(3*LANES)==0&&held_at!=pixels);
            @(posedge clk);
            cycles=cycles+1;
            if(valid&&!ready)begin
                held_at=pixels;
                held_mask=mask;
            end
            if(held_at==pixels&&ready&&(!valid||mask!==held_mask))$fatal(1,"Output changed while stalled");
            if(valid&&ready)begin
                if((row*64+col)!==pixels)$fatal(1,"Output coordinate error at pixel %0d",pixels);
                for(i=0;i<LANES;i=i+1)begin
                    if(mask[i]!==expected[pixels+i])$fatal(1,"Mask mismatch at pixel %0d",pixels+i);
                end
                pixels=pixels+LANES;
            end
            if(cycles>5000000)$fatal(1,"Timeout");
            @(negedge clk);
        end
        if(pixels!=4096)$fatal(1,"Wrong output count %0d",pixels);
        $display("RESULT lanes=%0d pixels=%0d cycles=%0d edges=%0d stall=%0d",LANES,pixels,cycles,edge_total,stalls);
        $finish;
    end
endmodule
