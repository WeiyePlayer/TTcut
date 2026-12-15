#include "TTNative.h"
#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>
#include <opencv2/imgcodecs.hpp>
#include <cmath>
#include <cstdio>
#include <string>
#include <memory>
#include <algorithm>
#include <vector>
extern "C" {
#include <libavformat/avformat.h>
#include <libavcodec/avcodec.h>
#include <libavfilter/avfilter.h>
#include <libavfilter/buffersrc.h>
#include <libavfilter/buffersink.h>
#include <libavutil/hwcontext.h>
#include <libavutil/opt.h>
}
static thread_local std::string lastError;
static thread_local bool hardwareDecodeError;
static int fail(const std::string &message, int code = 0, bool hardware = false) {
    hardwareDecodeError = hardware;
    char detail[AV_ERROR_MAX_STRING_SIZE] = {};
    if (code < 0) av_strerror(code, detail, sizeof(detail));
    lastError = message + (code < 0 ? std::string(": ") + detail : ""); return -1;
}
const char *tt_last_error() { return lastError.c_str(); }
int tt_last_error_is_hardware_decode() { return hardwareDecodeError; }
struct TTReader {
    AVFormatContext *format = nullptr;
    AVCodecContext *codec = nullptr;
    AVPacket *packet = av_packet_alloc();
    AVFrame *frame = av_frame_alloc(), *filtered = av_frame_alloc();
    AVFrame *mapped = nullptr;
    AVFilterGraph *graph = nullptr;
    AVFilterContext *input = nullptr, *output = nullptr;
    int stream = -1, rotation = 0, hdr = 0, sampleFps = 0;
    bool eof = false, flushed = false;
    int64_t lastPts = AV_NOPTS_VALUE, lastDuration = 0;
    int64_t index = 0;
    double fps = 30, start = 0;
    cv::Mat pixels;
    ~TTReader() {
        av_frame_free(&mapped);
        avfilter_graph_free(&graph); av_frame_free(&filtered); av_frame_free(&frame);
        av_packet_free(&packet); avcodec_free_context(&codec); avformat_close_input(&format);
    }
};
static AVPixelFormat selectVideoToolbox(AVCodecContext *, const AVPixelFormat *formats) {
    for (; *formats != AV_PIX_FMT_NONE; ++formats)
        if (*formats == AV_PIX_FMT_VIDEOTOOLBOX) return *formats;
    return AV_PIX_FMT_NONE;
}
TTReader *tt_reader_open(const char *path, int rotation, int hdr, double fps, int videoToolbox) {
    auto r = std::make_unique<TTReader>();
    av_log_set_level(AV_LOG_ERROR);
    int code = avformat_open_input(&r->format, path, nullptr, nullptr);
    if (code < 0) { fail("open video", code); return nullptr; }
    code = avformat_find_stream_info(r->format, nullptr);
    if (code < 0) { fail("read video streams", code); return nullptr; }
    const AVCodec *decoder = nullptr;
    r->stream = av_find_best_stream(r->format, AVMEDIA_TYPE_VIDEO, -1, -1, &decoder, 0);
    if (r->stream < 0) { fail("video stream missing"); return nullptr; }
    auto stream = r->format->streams[r->stream];
    r->codec = avcodec_alloc_context3(decoder);
    avcodec_parameters_to_context(r->codec, stream->codecpar);
    if (videoToolbox) {
        code = av_hwdevice_ctx_create(&r->codec->hw_device_ctx, AV_HWDEVICE_TYPE_VIDEOTOOLBOX, nullptr, nullptr, 0);
        if (code < 0) { fail("create VideoToolbox device", code, true); return nullptr; }
        r->mapped = av_frame_alloc();
        if (!r->mapped) { fail("allocate mapped frame", AVERROR(ENOMEM)); return nullptr; }
        r->codec->get_format = selectVideoToolbox;
        r->codec->thread_count = 1;
    } else {
        r->codec->thread_count = 2;
    }
    code = avcodec_open2(r->codec, decoder, nullptr);
    if (code < 0) { fail("open decoder", code, videoToolbox); return nullptr; }
    r->rotation = ((rotation % 360) + 360) % 360; r->hdr = hdr; r->fps = fps;
    r->start = stream->start_time == AV_NOPTS_VALUE ? 0 : stream->start_time * av_q2d(stream->time_base);
    return r.release();
}
TTReader *tt_reader_open_sampled(const char *path, int rotation, int hdr, double fps, int sampleFps) {
    if (sampleFps <= 0) { fail("invalid sampling rate"); return nullptr; }
    TTReader *r = tt_reader_open(path, rotation, hdr, fps, 0);
    if (r) r->sampleFps = sampleFps;
    return r;
}
static int createGraph(TTReader *r) {
    // Fast sampling pins one thread: sliced filters change HDR pixels with the thread count.
    r->graph = avfilter_graph_alloc(); r->graph->nb_threads = r->sampleFps ? 1 : 2;
    auto timebase = r->format->streams[r->stream]->time_base;
    std::string args = "video_size=" + std::to_string(r->frame->width) + "x" + std::to_string(r->frame->height)
        + ":pix_fmt=" + std::to_string(r->frame->format) + ":time_base=" + std::to_string(timebase.num) + "/" + std::to_string(timebase.den)
        + ":pixel_aspect=1/1";
    int code = avfilter_graph_create_filter(&r->input, avfilter_get_by_name("buffer"), "input", args.c_str(), nullptr, r->graph);
    if (code < 0) return fail("create decoder filter input", code);
    AVBufferSrcParameters *parameters = av_buffersrc_parameters_alloc();
    parameters->color_space = r->frame->colorspace;
    parameters->color_range = r->frame->color_range;
    code = av_buffersrc_parameters_set(r->input, parameters); av_free(parameters);
    if (code < 0) return fail("configure frame colorspace", code);
    code = avfilter_graph_create_filter(&r->output, avfilter_get_by_name("buffersink"), "output", nullptr, nullptr, r->graph);
    if (code < 0) return fail("create decoder filter output", code);
    // Tone mapping is confined to analysis/display pixels. Exports always read the original precision media.
    const char *tonemap = "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=full";
    std::string chain = r->hdr ? std::string(tonemap) + ",format=bgr24" : "format=bgr24";
    if (r->sampleFps) {
        // Mirrors worker/ttcut_worker/mobilenet_sampling.py so both platforms sample the same frames.
        // Like FFmpeg's autorotate, turn the coded frame upright before any colour conversion.
        const bool quarter = r->rotation == 90 || r->rotation == 270;
        const std::string upright = r->rotation == 90 ? "transpose=clock," : r->rotation == 180 ? "hflip,vflip,"
            : r->rotation == 270 ? "transpose=cclock," : "";
        const int width = quarter ? r->frame->height : r->frame->width, height = quarter ? r->frame->width : r->frame->height;
        chain = upright + "setpts=PTS-STARTPTS,fps=" + std::to_string(r->sampleFps) + (r->hdr ? std::string(",") + tonemap : "")
            + ",scale=" + std::to_string(width) + ":" + std::to_string(height) + ":flags=area,format=bgr24";
    }
    AVFilterInOut *inputs = avfilter_inout_alloc(), *outputs = avfilter_inout_alloc();
    outputs->name = av_strdup("in"); outputs->filter_ctx = r->input; outputs->pad_idx = 0;
    inputs->name = av_strdup("out"); inputs->filter_ctx = r->output; inputs->pad_idx = 0;
    code = avfilter_graph_parse_ptr(r->graph, chain.c_str(), &inputs, &outputs, nullptr);
    avfilter_inout_free(&inputs); avfilter_inout_free(&outputs);
    if (code < 0) return fail("parse decoder filter", code);
    code = avfilter_graph_config(r->graph, nullptr);
    return code < 0 ? fail("configure decoder filter", code) : 0;
}
static int emitFrame(TTReader *r, TTFrame *out, double timestamp) {
    cv::Mat raw(r->filtered->height, r->filtered->width, CV_8UC3, r->filtered->data[0], r->filtered->linesize[0]);
    if (r->sampleFps) raw.copyTo(r->pixels);  // already upright
    else if (r->rotation == 90) cv::rotate(raw, r->pixels, cv::ROTATE_90_CLOCKWISE);
    else if (r->rotation == 180) cv::rotate(raw, r->pixels, cv::ROTATE_180);
    else if (r->rotation == 270) cv::rotate(raw, r->pixels, cv::ROTATE_90_COUNTERCLOCKWISE);
    else raw.copyTo(r->pixels);
    av_frame_unref(r->filtered);
    *out = {r->pixels.data, r->pixels.cols, r->pixels.rows, (int)r->pixels.step, r->index++, std::max(0.0, timestamp)};
    return 1;
}
/* Decodes the next frame into r->frame: 1 frame, 0 end of stream, -1 error. */
static int decodeFrame(TTReader *r) {
    while (true) {
        int code = avcodec_receive_frame(r->codec, r->frame);
        if (code == AVERROR_EOF) return 0;
        if (code >= 0) return 1;
        if (code != AVERROR(EAGAIN)) return fail("receive frame", code);
        if (r->eof) return fail("decoder stopped before EOF");
        while ((code = av_read_frame(r->format, r->packet)) >= 0) {
            if (r->packet->stream_index == r->stream) break;
            av_packet_unref(r->packet);
        }
        if (code == AVERROR_EOF) {
            r->eof = true;
            code = avcodec_send_packet(r->codec, nullptr);
        } else {
            if (code < 0) return fail("read packet", code);
            code = avcodec_send_packet(r->codec, r->packet);
            av_packet_unref(r->packet);
        }
        if (code < 0) return fail("decode packet", code);
    }
}
static int nextSampled(TTReader *r, TTFrame *out) {
    while (true) {
        if (r->graph) {
            int code = av_buffersink_get_frame(r->output, r->filtered);
            if (code >= 0) {
                // Sample n of the 1/fps grid, the same timestamp the Python worker assigns.
                return emitFrame(r, out, r->index / (double)r->sampleFps);
            }
            if (code == AVERROR_EOF) return 0;
            if (code != AVERROR(EAGAIN)) return fail("convert frame output", code);
        }
        if (r->flushed) return fail("sampling filter stopped before EOF");
        int status = decodeFrame(r);
        if (status < 0) return -1;
        if (status == 0) {
            if (!r->graph) return 0;
            // Like the FFmpeg CLI, close the input at the end of the last frame.
            int64_t end = r->lastPts == AV_NOPTS_VALUE ? AV_NOPTS_VALUE : r->lastPts + r->lastDuration;
            int code = av_buffersrc_close(r->input, end, AV_BUFFERSRC_FLAG_PUSH);
            if (code < 0) return fail("flush sampling filter", code);
            r->flushed = true;
            continue;
        }
        if (!r->graph && createGraph(r) < 0) return -1;
        r->frame->pts = r->frame->best_effort_timestamp;
        if (r->frame->pts != AV_NOPTS_VALUE) {
            r->lastPts = r->frame->pts;
            r->lastDuration = r->frame->duration;
        }
        int code = av_buffersrc_add_frame_flags(r->input, r->frame, 0);
        av_frame_unref(r->frame);
        if (code < 0) return fail("convert frame input", code);
    }
}
int tt_reader_next(TTReader *r, TTFrame *out) {
    if (!r || !out) return fail("invalid decoder");
    if (r->sampleFps) {
        try { return nextSampled(r, out); } catch (const std::exception &e) { return fail(e.what()); }
    }
    try {
        while (true) {
            int code = avcodec_receive_frame(r->codec, r->frame);
            if (code == AVERROR_EOF) return 0;
            if (code == AVERROR(EAGAIN)) {
                if (r->eof) return fail("decoder stopped before EOF");
                while ((code = av_read_frame(r->format, r->packet)) >= 0) {
                    if (r->packet->stream_index == r->stream) break;
                    av_packet_unref(r->packet);
                }
                if (code == AVERROR_EOF) {
                    r->eof = true;
                    code = avcodec_send_packet(r->codec, nullptr);
                } else {
                    if (code < 0) return fail("read packet", code);
                    code = avcodec_send_packet(r->codec, r->packet);
                    av_packet_unref(r->packet);
                }
                if (code < 0) return fail("decode packet", code, r->mapped != nullptr);
                continue;
            }
            if (code < 0) return fail("receive frame", code, r->mapped != nullptr);
            if (r->mapped) {
                if (r->frame->format != AV_PIX_FMT_VIDEOTOOLBOX)
                    return fail("expected VideoToolbox frame", 0, true);
                // FFmpeg maps the CVPixelBuffer read-only and copies the frame properties, including PTS.
                code = av_hwframe_map(r->mapped, r->frame, AV_HWFRAME_MAP_READ);
                if (code < 0) return fail("map VideoToolbox frame", code, true);
                av_frame_unref(r->frame);
                av_frame_move_ref(r->frame, r->mapped);
                if (r->index == 0) fprintf(stderr, "TTcut decode: videotoolbox (mapped)\n");
            }
            if (!r->graph && createGraph(r) < 0) return -1;
            int64_t pts = r->frame->best_effort_timestamp;
            const double timestamp = pts == AV_NOPTS_VALUE ? r->index / r->fps : pts * av_q2d(r->format->streams[r->stream]->time_base) - r->start;
            code = av_buffersrc_add_frame_flags(r->input, r->frame, AV_BUFFERSRC_FLAG_KEEP_REF);
            if (code < 0) return fail("convert frame input", code);
            code = av_buffersink_get_frame(r->output, r->filtered);
            if (code < 0) return fail("convert frame output", code);
            cv::Mat raw(r->filtered->height, r->filtered->width, CV_8UC3, r->filtered->data[0], r->filtered->linesize[0]);
            if (r->rotation == 90) cv::rotate(raw, r->pixels, cv::ROTATE_90_CLOCKWISE);
            else if (r->rotation == 180) cv::rotate(raw, r->pixels, cv::ROTATE_180);
            else if (r->rotation == 270) cv::rotate(raw, r->pixels, cv::ROTATE_90_COUNTERCLOCKWISE);
            else raw.copyTo(r->pixels);
            av_frame_unref(r->filtered); av_frame_unref(r->frame);
            *out = {r->pixels.data, r->pixels.cols, r->pixels.rows, (int)r->pixels.step, r->index++, std::max(0.0, timestamp)};
            return 1;
        }
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_reader_seek(TTReader *r, double seconds) {
    if (!r || !std::isfinite(seconds) || seconds < 0) return fail("invalid seek");
    auto stream = r->format->streams[r->stream];
    int64_t target = (int64_t)((seconds + r->start) / av_q2d(stream->time_base));
    int code = av_seek_frame(r->format, r->stream, target, AVSEEK_FLAG_BACKWARD);
    if (code < 0) return fail("seek video", code);
    avcodec_flush_buffers(r->codec); avfilter_graph_free(&r->graph); r->input = nullptr; r->output = nullptr; r->eof = false;
    r->index = (int64_t)std::llround(seconds * r->fps);
    return 0;
}
void tt_reader_close(TTReader *r) { delete r; }
static void normalize(const cv::Mat &pixels, float *out) {
    const float mean[] = {.485f, .456f, .406f}, std[] = {.229f, .224f, .225f};
    int count = pixels.cols * pixels.rows;
    for (int y = 0; y < pixels.rows; ++y) {
        const uint8_t *row = pixels.ptr(y);
        for (int x = 0; x < pixels.cols; ++x) for (int c = 0; c < 3; ++c)
            out[c * count + y * pixels.cols + x] = (row[x * 3 + c] / 255.0f - mean[c]) / std[c];
    }
}
static cv::Mat affine(int width, int height, int mw, int mh, bool inverse = false) {
    cv::Point2f c(width / 2.f, height / 2.f), d(mw / 2.f, mh / 2.f);
    float s = std::max(width, height) / 2.f, t = mw / 2.f;
    cv::Point2f src[3] = {c, {c.x, c.y-s}, {c.x-s, c.y-s}};
    cv::Point2f dst[3] = {d, {d.x, d.y-t}, {d.x-t, d.y-t}};
    return inverse ? cv::getAffineTransform(dst, src) : cv::getAffineTransform(src, dst);
}
int tt_prepare_blurball(const TTFrame *f, int x, int y, int w, int h, int mw, int mh, float *out) {
    try {
        cv::Mat frame(f->height, f->width, CV_8UC3, const_cast<uint8_t *>(f->bytes), f->stride), warped;
        cv::warpAffine(frame(cv::Rect(x,y,w,h)), warped, affine(w,h,mw,mh), cv::Size(mw,mh), cv::INTER_LINEAR);
        normalize(warped, out); return 0;
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_prepare_mobilenet_small(const TTFrame *f, int width, float *out) {
    if (!f || !out || width <= 0) return fail("invalid fast-mode frame");
    try {
        cv::Mat frame(f->height, f->width, CV_8UC3, const_cast<uint8_t *>(f->bytes), f->stride), resized, decoded, rgb;
        cv::resize(frame, resized, cv::Size(width, 256), 0, 0, cv::INTER_AREA);
        std::vector<uchar> encoded;
        if (!cv::imencode(".jpg", resized, encoded, {cv::IMWRITE_JPEG_QUALITY, 95})) return fail("fast-mode JPEG encoding");
        decoded = cv::imdecode(encoded, cv::IMREAD_COLOR);
        if (decoded.cols != width || decoded.rows != 256 || decoded.type() != CV_8UC3) return fail("fast-mode JPEG decoding");
        cv::cvtColor(decoded, rgb, cv::COLOR_BGR2RGB);
        normalize(rgb, out); return 0;
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_prepare_table(const TTFrame *f, float *out) {
    try {
        cv::Mat frame(f->height, f->width, CV_8UC3, const_cast<uint8_t *>(f->bytes), f->stride), rgb, resized;
        cv::cvtColor(frame, rgb, cv::COLOR_BGR2RGB); cv::resize(rgb, resized, cv::Size(1600,896), 0,0,cv::INTER_LINEAR);
        normalize(resized, out); return 0;
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_table_peak_candidates(const float *data, int w, int h, int iw, int ih, float threshold, TTDetection *out, int capacity) {
    if (!data || !out || w <= 0 || h <= 0 || iw <= 0 || ih <= 0 || capacity <= 0 || !std::isfinite(threshold))
        return fail("invalid table peak request");
    try {
        cv::Mat heat(h, w, CV_32F, const_cast<float *>(data)), pooled;
        cv::dilate(heat, pooled, cv::getStructuringElement(cv::MORPH_RECT, cv::Size(9, 9)));
        struct Peak { int index; float value; };
        std::vector<Peak> peaks;
        for (int y = 0; y < h; ++y) for (int x = 0; x < w; ++x) {
            const float value = heat.at<float>(y, x);
            if (std::isfinite(value) && value >= threshold && value == pooled.at<float>(y, x))
                peaks.push_back({y * w + x, value});
        }
        std::sort(peaks.begin(), peaks.end(), [](const Peak &a, const Peak &b) {
            return a.value != b.value ? a.value > b.value : a.index < b.index;
        });
        const int count = std::min(capacity, static_cast<int>(peaks.size()));
        for (int i = 0; i < count; ++i) {
            const int x = peaks[i].index % w, y = peaks[i].index / w;
            out[i] = {(x + 0.5) * iw / w - 0.5, (y + 0.5) * ih / h - 0.5, peaks[i].value};
        }
        return count;
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_decode_heatmap(const float *data, int w, int h, float threshold, int rx, int ry, int rw, int rh, TTDetection *out, int capacity) {
    try {
        cv::Mat heat(h,w,CV_32F,const_cast<float *>(data)), mask, labels;
        if (!cv::checkRange(heat)) return 0;
        cv::compare(heat, threshold, mask, cv::CMP_GT);
        int count = cv::connectedComponents(mask, labels, 8), n = 0;
        std::vector<double> weights(count), xs(count), ys(count);
        for (int y=0;y<h;++y) for (int x=0;x<w;++x) {
            int l=labels.at<int>(y,x); if (!l) continue;
            double v=heat.at<float>(y,x); weights[l]+=v; xs[l]+=x*v; ys[l]+=y*v;
        }
        cv::Mat inverse=affine(rw,rh,w,h,true);
        for (int l=1;l<count;++l) {
            if (weights[l]<=0) continue;
            if (n>=capacity) return fail("heatmap component capacity exceeded");
            double x=xs[l]/weights[l], y=ys[l]/weights[l];
            out[n++]={inverse.at<double>(0,0)*x+inverse.at<double>(0,1)*y+inverse.at<double>(0,2)+rx,
                      inverse.at<double>(1,0)*x+inverse.at<double>(1,1)*y+inverse.at<double>(1,2)+ry, weights[l]};
        }
        return n;
    } catch (const std::exception &e) { return fail(e.what()); }
}
