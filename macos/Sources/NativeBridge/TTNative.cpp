#include "TTNative.h"
#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>
#include <opencv2/imgcodecs.hpp>
#include <cmath>
#include <cstdio>
#include <string>
#include <memory>
#include <algorithm>
#include <thread>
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
    int stream = -1, rotation = 0, hdr = 0, sampleFps = 0, fullFrame = 0;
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
        const unsigned hw = std::thread::hardware_concurrency();
        r->codec->thread_count = hw > 0 ? std::min<int>(static_cast<int>(hw), 8) : 4;
    }
    code = avcodec_open2(r->codec, decoder, nullptr);
    if (code < 0) { fail("open decoder", code, videoToolbox); return nullptr; }
    r->rotation = ((rotation % 360) + 360) % 360; r->hdr = hdr; r->fps = fps;
    r->start = stream->start_time == AV_NOPTS_VALUE ? 0 : stream->start_time * av_q2d(stream->time_base);
    return r.release();
}
TTReader *tt_reader_open_sampled(const char *path, int rotation, int hdr, double fps, int sampleFps, int fullFrame) {
    if (sampleFps <= 0) { fail("invalid sampling rate"); return nullptr; }
    TTReader *r = tt_reader_open(path, rotation, hdr, fps, 0);
    if (r) { r->sampleFps = sampleFps; r->fullFrame = fullFrame ? 1 : 0; }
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
        // Apply fps decimation before lossless upright transposition so discarded frames are not rotated.
        const bool quarter = r->rotation == 90 || r->rotation == 270;
        const std::string upright = r->rotation == 90 ? ",transpose=clock" : r->rotation == 180 ? ",hflip,vflip"
            : r->rotation == 270 ? ",transpose=cclock" : "";
        const int width = quarter ? r->frame->height : r->frame->width, height = quarter ? r->frame->width : r->frame->height;
        std::string view;
        if (r->fullFrame) {
            // view_filter(FULL_FRAME) in mobilenet_sampling.py, verbatim.
            view = "scale=448:252:force_original_aspect_ratio=decrease:flags=bicubic,"
                   "pad=448:252:(ow-iw)/2:(oh-ih)/2:black,format=rgb24";
        } else {
            const int unit = std::min(width / 4, height / 3);
            if (unit <= 0) return fail("video dimensions are too small for 4:3 center crop");
            const int cropW = 4 * unit, cropH = 3 * unit;
            const int left = (width - cropW) / 2, top = (height - cropH) / 2;
            view = "crop=" + std::to_string(cropW) + ":" + std::to_string(cropH) + ":"
                + std::to_string(left) + ":" + std::to_string(top) + ",scale=340:255:flags=bicubic,format=rgb24";
        }
        chain = "setpts=PTS-STARTPTS,fps=fps=" + std::to_string(r->sampleFps)
            + ":start_time=0:round=near" + upright + (r->hdr ? std::string(",") + tonemap : "") + "," + view;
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
    const bool needsRotate = !r->sampleFps && (r->rotation == 90 || r->rotation == 180 || r->rotation == 270);
    if (!needsRotate && r->filtered->linesize[0] > 0) {
        // Keep r->filtered alive until the next tt_reader_next / seek / close to avoid a full-frame copy.
        *out = {r->filtered->data[0], r->filtered->width, r->filtered->height, r->filtered->linesize[0],
                r->index++, std::max(0.0, timestamp)};
        return 1;
    }
    cv::Mat raw(r->filtered->height, r->filtered->width, CV_8UC3, r->filtered->data[0], r->filtered->linesize[0]);
    if (!needsRotate) raw.copyTo(r->pixels);
    else if (r->rotation == 90) cv::rotate(raw, r->pixels, cv::ROTATE_90_CLOCKWISE);
    else if (r->rotation == 180) cv::rotate(raw, r->pixels, cv::ROTATE_180);
    else cv::rotate(raw, r->pixels, cv::ROTATE_90_COUNTERCLOCKWISE);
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
        if (code != AVERROR(EAGAIN)) return fail("receive frame", code, r->mapped != nullptr);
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
static int filterAndEmit(TTReader *r, TTFrame *out, double timestamp) {
    if (r->mapped) {
        if (r->frame->format != AV_PIX_FMT_VIDEOTOOLBOX)
            return fail("expected VideoToolbox frame", 0, true);
        // FFmpeg maps the CVPixelBuffer read-only and copies the frame properties, including PTS.
        int code = av_hwframe_map(r->mapped, r->frame, AV_HWFRAME_MAP_READ);
        if (code < 0) return fail("map VideoToolbox frame", code, true);
        av_frame_unref(r->frame);
        av_frame_move_ref(r->frame, r->mapped);
        if (r->index == 0) fprintf(stderr, "TTcut decode: videotoolbox (mapped)\n");
    }
    if (!r->graph && createGraph(r) < 0) return -1;
    int code = av_buffersrc_add_frame_flags(r->input, r->frame, 0);
    av_frame_unref(r->frame);
    if (code < 0) return fail("convert frame input", code);
    code = av_buffersink_get_frame(r->output, r->filtered);
    if (code < 0) return fail("convert frame output", code);
    return emitFrame(r, out, timestamp);
}
int tt_reader_next(TTReader *r, TTFrame *out) {
    if (!r || !out) return fail("invalid decoder");
    av_frame_unref(r->filtered);
    if (r->sampleFps) {
        try { return nextSampled(r, out); } catch (const std::exception &e) { return fail(e.what()); }
    }
    try {
        int status = decodeFrame(r);
        if (status <= 0) return status;
        int64_t pts = r->frame->best_effort_timestamp;
        const double timestamp = pts == AV_NOPTS_VALUE
            ? r->index / r->fps
            : pts * av_q2d(r->format->streams[r->stream]->time_base) - r->start;
        return filterAndEmit(r, out, timestamp);
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_reader_next_at(TTReader *r, double minTimestamp, int maxFrames, TTFrame *out) {
    if (!r || !out || r->sampleFps || maxFrames <= 0) return fail("invalid decoder");
    av_frame_unref(r->filtered);
    try {
        const double timeBase = av_q2d(r->format->streams[r->stream]->time_base);
        for (int step = 0; step < maxFrames; ++step) {
            int status = decodeFrame(r);
            if (status <= 0) return status;
            int64_t pts = r->frame->best_effort_timestamp;
            const double rawTimestamp = pts == AV_NOPTS_VALUE ? r->index / r->fps : pts * timeBase - r->start;
            const double timestamp = std::max(0.0, rawTimestamp);
            if (timestamp < minTimestamp) {
                av_frame_unref(r->frame);
                r->index++;
                continue;
            }
            return filterAndEmit(r, out, rawTimestamp);
        }
        return -2;
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_reader_seek(TTReader *r, double seconds) {
    if (!r || !std::isfinite(seconds) || seconds < 0) return fail("invalid seek");
    av_frame_unref(r->filtered);
    auto stream = r->format->streams[r->stream];
    int64_t target = (int64_t)((seconds + r->start) / av_q2d(stream->time_base));
    int code = av_seek_frame(r->format, r->stream, target, AVSEEK_FLAG_BACKWARD);
    if (code < 0) return fail("seek video", code);
    avcodec_flush_buffers(r->codec); avfilter_graph_free(&r->graph); r->input = nullptr; r->output = nullptr; r->eof = false;
    r->index = (int64_t)std::llround(seconds * r->fps);
    return 0;
}
void tt_reader_close(TTReader *r) { delete r; }
struct NormalizeLUT {
    float table[3][256];
    NormalizeLUT() {
        const float mean[] = {.485f, .456f, .406f}, std[] = {.229f, .224f, .225f};
        for (int c = 0; c < 3; ++c)
            for (int v = 0; v < 256; ++v)
                table[c][v] = (v / 255.0f - mean[c]) / std[c];
    }
};
static const NormalizeLUT &normalizeLut() {
    static const NormalizeLUT lut;
    return lut;
}
static void normalize(const cv::Mat &pixels, float *out) {
    const auto &lut = normalizeLut().table;
    const int cols = pixels.cols, rows = pixels.rows;
    const int count = cols * rows;
    float *out0 = out;
    float *out1 = out + count;
    float *out2 = out + 2 * count;
    for (int y = 0; y < rows; ++y) {
        const uint8_t *row = pixels.ptr<uint8_t>(y);
        float *d0 = out0 + y * cols;
        float *d1 = out1 + y * cols;
        float *d2 = out2 + y * cols;
        for (int x = 0; x < cols; ++x) {
            const uint8_t *px = row + x * 3;
            d0[x] = lut[0][px[0]];
            d1[x] = lut[1][px[1]];
            d2[x] = lut[2][px[2]];
        }
    }
}
static cv::Mat affine(int width, int height, int mw, int mh, bool inverse = false) {
    cv::Point2f c(width / 2.f, height / 2.f), d(mw / 2.f, mh / 2.f);
    float s = std::max(width, height) / 2.f, t = mw / 2.f;
    cv::Point2f src[3] = {c, {c.x, c.y-s}, {c.x-s, c.y-s}};
    cv::Point2f dst[3] = {d, {d.x, d.y-t}, {d.x-t, d.y-t}};
    return inverse ? cv::getAffineTransform(dst, src) : cv::getAffineTransform(src, dst);
}
static const cv::Mat &cachedAffine(int width, int height, int mw, int mh, bool inverse) {
    struct Entry { int w = 0, h = 0, mw = 0, mh = 0; cv::Mat mat; };
    static thread_local Entry forward, backward;
    Entry &slot = inverse ? backward : forward;
    if (slot.w != width || slot.h != height || slot.mw != mw || slot.mh != mh || slot.mat.empty()) {
        slot = {width, height, mw, mh, affine(width, height, mw, mh, inverse)};
    }
    return slot.mat;
}
int tt_prepare_blurball(const TTFrame *f, int x, int y, int w, int h, int mw, int mh, float *out) {
    try {
        static thread_local cv::Mat warped;
        cv::Mat frame(f->height, f->width, CV_8UC3, const_cast<uint8_t *>(f->bytes), f->stride);
        cv::warpAffine(frame(cv::Rect(x,y,w,h)), warped, cachedAffine(w,h,mw,mh,false), cv::Size(mw,mh), cv::INTER_LINEAR);
        normalize(warped, out); return 0;
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_prepare_mobilenet_v4(const TTFrame *f, float *out) {
    const bool crop = f && f->width == 340 && f->height == 255, full = f && f->width == 448 && f->height == 252;
    if (!f || !f->bytes || !out || !(crop || full)) return fail("invalid fast-mode frame");
    try {
        cv::Mat rgb(f->height, f->width, CV_8UC3, const_cast<uint8_t *>(f->bytes), f->stride);
        normalize(rgb, out); return 0;
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_prepare_tablenet_d2(const TTFrame *f, int tw, int th, double scale, double ox, double oy, float *out) {
    if (!f || !f->bytes || !out || tw <= 0 || th <= 0 || !std::isfinite(scale) || scale <= 0) return fail("invalid table frame");
    try {
        // Mirrors tablenet_d2.preprocess: the thumbnail uses area averaging (Pillow BILINEAR thumbnail),
        // then a centre-convention affine letterbox with constant 114 padding.
        cv::Mat frame(f->height, f->width, CV_8UC3, const_cast<uint8_t *>(f->bytes), f->stride), rgb, thumb, boxed;
        cv::cvtColor(frame, rgb, cv::COLOR_BGR2RGB);
        if (tw != f->width || th != f->height) cv::resize(rgb, thumb, cv::Size(tw, th), 0, 0, cv::INTER_AREA);
        else thumb = rgb;
        const double shift = 0.5 * scale - 0.5;
        cv::Mat matrix = (cv::Mat_<double>(2, 3) << scale, 0, ox + shift, 0, scale, oy + shift);
        cv::warpAffine(thumb, boxed, matrix, cv::Size(512, 288), cv::INTER_LINEAR, cv::BORDER_CONSTANT, cv::Scalar(114, 114, 114));
        normalize(boxed, out); return 0;
    } catch (const std::exception &e) { return fail(e.what()); }
}
int tt_decode_heatmap(const float *data, int w, int h, float threshold, int rx, int ry, int rw, int rh, TTDetection *out, int capacity) {
    try {
        int minX = w, maxX = -1, minY = h, maxY = -1;
        for (int y = 0; y < h; ++y) {
            const float *row = data + y * w;
            for (int x = 0; x < w; ++x) {
                const float v = row[x];
                if (!std::isfinite(v)) return 0;
                if (v > threshold) {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
        }
        if (maxX < minX) return 0;
        const int bw = maxX - minX + 1, bh = maxY - minY + 1;
        static thread_local cv::Mat mask, labels;
        cv::Mat heat(h, w, CV_32F, const_cast<float *>(data));
        cv::Mat sub = heat(cv::Rect(minX, minY, bw, bh));
        cv::compare(sub, threshold, mask, cv::CMP_GT);
        int count = cv::connectedComponents(mask, labels, 8), n = 0;
        std::vector<double> weights(count), xs(count), ys(count);
        for (int y = 0; y < bh; ++y) {
            const int *lrow = labels.ptr<int>(y);
            const float *hrow = sub.ptr<float>(y);
            const int gy = minY + y;
            for (int x = 0; x < bw; ++x) {
                int l = lrow[x]; if (!l) continue;
                double v = hrow[x];
                weights[l] += v;
                xs[l] += (minX + x) * v;
                ys[l] += gy * v;
            }
        }
        const cv::Mat &inverse = cachedAffine(rw, rh, w, h, true);
        const double m00 = inverse.at<double>(0, 0), m01 = inverse.at<double>(0, 1), m02 = inverse.at<double>(0, 2);
        const double m10 = inverse.at<double>(1, 0), m11 = inverse.at<double>(1, 1), m12 = inverse.at<double>(1, 2);
        for (int l = 1; l < count; ++l) {
            if (weights[l] <= 0) continue;
            if (n >= capacity) return fail("heatmap component capacity exceeded");
            double x = xs[l] / weights[l], y = ys[l] / weights[l];
            out[n++] = {m00 * x + m01 * y + m02 + rx, m10 * x + m11 * y + m12 + ry, weights[l]};
        }
        return n;
    } catch (const std::exception &e) { return fail(e.what()); }
}
