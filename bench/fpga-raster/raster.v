// The host loads normalized non-horizontal edges, then starts one 64x64 tile.
// An edge word is {polygon_last, y_delta, x_delta, y_low, x_low}.
// Each coordinate field is signed 15-bit. Edges must have positive y_delta.
module raster #(
    parameter LANES = 1,
    parameter PIPELINED = 0
) (
    input wire clk,
    input wire reset,
    input wire load_we,
    input wire [9:0] load_addr,
    input wire [60:0] load_edge,
    input wire start,
    input wire [10:0] edge_count,
    output wire busy,
    input wire out_ready,
    output wire out_valid,
    output reg [5:0] col,
    output reg [5:0] row,
    output reg [LANES-1:0] mask
);
    localparam IDLE=2'd0, RUN=2'd1, EMIT=2'd2;
    localparam [5:0] LAST_COL=64-LANES;
    reg [1:0] state;
    reg [10:0] next_edge, limit;
    reg have_edge, is_final_edge;
    reg [LANES-1:0] parity, union_mask;
    reg product_valid, crossing_valid;
    reg signed [30:0] product_left, product_right;
    reg product_active, product_polygon_last, product_final;
    reg signed [31:0] product_delta;
    reg [LANES-1:0] pending_crossings;
    reg pending_polygon_last, pending_final;

    reg [60:0] edges [0:1023];
    reg [60:0] edge_word;
    wire issue=(state==RUN)&&(next_edge<limit);
    always @(posedge clk) begin
        if(load_we&&state==IDLE) edges[load_addr]<=load_edge;
        if(issue) edge_word<=edges[next_edge[9:0]];
    end

    wire signed [14:0] y_step=edge_word[59:45], x_step=edge_word[44:30];
    wire signed [14:0] y_low=edge_word[29:15], x_low=edge_word[14:0];
    wire signed [15:0] x_center={3'b000,col,7'b1000000};
    wire signed [15:0] y_center={3'b000,row,7'b1000000};
    wire signed [15:0] y_distance=y_center-y_low, x_distance=x_center-x_low;
    wire active=(y_distance>=0)&&(y_distance<y_step);
    wire signed [30:0] left_product=x_step*y_distance, right_product=y_step*x_distance;
    wire signed [31:0] cross_at_first_pixel=left_product-right_product;
    wire signed [31:0] delta_per_pixel={{10{y_step[14]}},y_step,7'b0000000};
    wire [LANES-1:0] crossings;
    wire [LANES-1:0] product_crossings;
    wire signed [31:0] product_cross_at_first=$signed(product_left)-$signed(product_right);
    genvar lane;
    generate for(lane=0;lane<LANES;lane=lane+1) begin : lanes
        localparam signed [31:0] INDEX=lane;
        wire signed [31:0] offset=delta_per_pixel*INDEX;
        assign crossings[lane]=active&&(cross_at_first_pixel>offset);
        wire signed [31:0] product_offset=product_delta*INDEX;
        assign product_crossings[lane]=product_active&&(product_cross_at_first>product_offset);
    end endgenerate
    wire [LANES-1:0] toggled=parity^crossings;
    wire [LANES-1:0] union_after=union_mask|(edge_word[60]?toggled:{LANES{1'b0}});
    wire [LANES-1:0] pipelined_toggled=parity^pending_crossings;
    wire [LANES-1:0] pipelined_union=union_mask|(pending_polygon_last?pipelined_toggled:{LANES{1'b0}});
    assign out_valid=state==EMIT;
    assign busy=state!=IDLE;

    always @(posedge clk) begin
        if(reset) begin
            state<=IDLE;
            col<=0; row<=0; mask<=0;
            next_edge<=0; limit<=0;
            have_edge<=0; is_final_edge<=0;
            parity<=0; union_mask<=0;
            product_valid<=0; crossing_valid<=0;
            product_left<=0; product_right<=0; product_active<=0;
            product_polygon_last<=0; product_final<=0; product_delta<=0;
            pending_crossings<=0; pending_polygon_last<=0; pending_final<=0;
        end else begin
            have_edge<=issue;
            product_valid<=PIPELINED&&have_edge;
            crossing_valid<=PIPELINED&&product_valid;
            if(PIPELINED&&have_edge) begin
                product_left<=left_product;
                product_right<=right_product;
                product_active<=active;
                product_delta<=delta_per_pixel;
                product_polygon_last<=edge_word[60];
                product_final<=is_final_edge;
            end
            if(PIPELINED&&product_valid) begin
                pending_crossings<=product_crossings;
                pending_polygon_last<=product_polygon_last;
                pending_final<=product_final;
            end
            if(issue) begin
                is_final_edge<=next_edge==limit-1'b1;
                next_edge<=next_edge+1'b1;
            end
            case(state)
                IDLE: if(start&&edge_count!=0&&edge_count<=1024) begin
                    col<=0; row<=0;
                    parity<=0; union_mask<=0;
                    next_edge<=0; limit<=edge_count;
                    state<=RUN;
                end
                RUN: begin
                    if(PIPELINED) begin
                        if(crossing_valid) begin
                            parity<=pending_polygon_last?{LANES{1'b0}}:pipelined_toggled;
                            union_mask<=pipelined_union;
                            if(pending_final) begin mask<=pipelined_union; state<=EMIT; end
                        end
                    end else if(have_edge) begin
                        parity<=edge_word[60]?{LANES{1'b0}}:toggled;
                        union_mask<=union_after;
                        if(is_final_edge) begin mask<=union_after; state<=EMIT; end
                    end
                end
                EMIT: if(out_ready) begin
                    if(col==LAST_COL&&row==63) state<=IDLE;
                    else begin
                        col<=col==LAST_COL?6'd0:col+LANES;
                        if(col==LAST_COL) row<=row+1'b1;
                        parity<=0; union_mask<=0; next_edge<=0;
                        state<=RUN;
                    end
                end
                default: state<=IDLE;
            endcase
        end
    end
endmodule
