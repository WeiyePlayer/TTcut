/*
 * TTcut MTP helper for macOS (prototype).
 *
 * A long-lived process that owns libmtp device sessions so USB stalls never block Electron.
 * Requests arrive on stdin, one per line: "<id>\t<command>\t<arg>..." with every argument
 * percent-encoded. Responses are single-line JSON on stdout:
 *   {"id":N,"ok":true,"result":...}
 *   {"id":N,"ok":false,"code":"ANDROID_...","message":"..."}
 *   {"id":N,"progress":BYTES,"total":BYTES}
 * SIGUSR1 cancels the transfer in progress. libmtp is not thread-safe, so commands run serially.
 */
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <libmtp.h>
#include <libusb.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

/* From TTcut's libmtp patch; weak, so an unpatched libmtp leaves it NULL and listing reads
 * each child separately. TTCUT_MTP_SLOW_LIST=1 forces that path for comparisons. */
extern int LIBMTP_TTcut_Get_Files_And_Folders_Fast(LIBMTP_mtpdevice_t *, uint32_t const, uint32_t const,
                                                   LIBMTP_file_t **) __attribute__((weak_import));

#define MAX_ARGS 8
#define MAX_DEVICES 16

typedef struct {
  uint32_t bus;
  uint8_t devnum;
  uint16_t vendor_id;
  uint16_t product_id;
  LIBMTP_mtpdevice_t *device;
  /* Consecutive failed opens. A phone that has just switched to file transfer often fails the
   * first open; only repeated failures mean another program holds it. */
  int open_failures;
  int busy;
  int seen;
} OpenDevice;

static OpenDevice devices[MAX_DEVICES];
static int device_count = 0;
static volatile sig_atomic_t cancel_requested = 0;
static long current_id = 0;
/* Protocol stream. libmtp prints diagnostics to stdout, so fd 1 is pointed at stderr. */
static FILE *out = NULL;

static void on_cancel(int signal_number) {
  (void)signal_number;
  cancel_requested = 1;
}

/* ---------- output ---------- */

static void json_string(FILE *stream, const char *value) {
  fputc('"', stream);
  for (const unsigned char *p = (const unsigned char *)(value ? value : ""); *p; p++) {
    switch (*p) {
      case '"': fputs("\\\"", stream); break;
      case '\\': fputs("\\\\", stream); break;
      case '\n': fputs("\\n", stream); break;
      case '\r': fputs("\\r", stream); break;
      case '\t': fputs("\\t", stream); break;
      default:
        if (*p < 0x20) fprintf(stream, "\\u%04x", *p);
        else fputc(*p, stream);
    }
  }
  fputc('"', stream);
}

static void fputc_out(int c) { fputc(c, out); }

static void fail(const char *code, const char *message) {
  fprintf(out, "{\"id\":%ld,\"ok\":false,\"code\":", current_id);
  json_string(out, code);
  fprintf(out, ",\"message\":");
  json_string(out, message);
  fprintf(out, "}\n");
  fflush(out);
}

static void ok_begin(void) { fprintf(out, "{\"id\":%ld,\"ok\":true,\"result\":", current_id); }
static void ok_end(void) { fprintf(out, "}\n"); fflush(out); }

/* ---------- input ---------- */

static int hex_value(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static void percent_decode(char *value) {
  char *out = value;
  for (char *in = value; *in; in++) {
    if (*in == '%' && hex_value(in[1]) >= 0 && hex_value(in[2]) >= 0) {
      *out++ = (char)(hex_value(in[1]) * 16 + hex_value(in[2]));
      in += 2;
    } else {
      *out++ = *in;
    }
  }
  *out = '\0';
}

static int parse_u64(const char *value, uint64_t *result) {
  char *end = NULL;
  errno = 0;
  if (*value < '0' || *value > '9') return 0;
  unsigned long long parsed = strtoull(value, &end, 10);
  if (errno || !end || *end) return 0;
  *result = (uint64_t)parsed;
  return 1;
}

static int parse_u32(const char *value, uint32_t *result) {
  uint64_t parsed = 0;
  if (!parse_u64(value, &parsed) || parsed > 0xFFFFFFFFULL) return 0;
  *result = (uint32_t)parsed;
  return 1;
}

/* ---------- devices ---------- */

static int is_android(LIBMTP_mtpdevice_t *device) {
  for (LIBMTP_device_extension_t *ext = device->extensions; ext; ext = ext->next) {
    if (ext->name && strstr(ext->name, "android.com")) return 1;
  }
  return 0;
}

static OpenDevice *find_device(const char *handle) {
  uint32_t bus = 0;
  unsigned devnum = 0;
  if (sscanf(handle, "u%" SCNu32 "-%u", &bus, &devnum) != 2) return NULL;
  for (int i = 0; i < device_count; i++) {
    if (devices[i].bus == bus && devices[i].devnum == devnum) return &devices[i];
  }
  return NULL;
}

static void release_device(int index) {
  if (devices[index].device) LIBMTP_Release_Device(devices[index].device);
  devices[index] = devices[device_count - 1];
  device_count--;
}

static int device_present(uint32_t bus, uint8_t devnum) {
  LIBMTP_raw_device_t *raw = NULL;
  int count = 0;
  if (LIBMTP_Detect_Raw_Devices(&raw, &count) != LIBMTP_ERROR_NONE) return 0;
  int present = 0;
  for (int i = 0; i < count; i++) {
    if (raw[i].bus_location == bus && raw[i].devnum == devnum) present = 1;
  }
  free(raw);
  return present;
}

/* Maps the device's error stack to a contract error code. */
static void fail_device(OpenDevice *entry, const char *fallback) {
  const char *code = fallback;
  char message[512] = "";
  if (cancel_requested) code = "ANDROID_TRANSFER_CANCELLED";
  if (entry && entry->device) {
    for (LIBMTP_error_t *error = LIBMTP_Get_Errorstack(entry->device); error; error = error->next) {
      if (error->errornumber == LIBMTP_ERROR_STORAGE_FULL) code = "ANDROID_STORAGE_FULL";
      if (error->errornumber == LIBMTP_ERROR_CANCELLED) code = "ANDROID_TRANSFER_CANCELLED";
      if (error->errornumber == LIBMTP_ERROR_NO_DEVICE_ATTACHED) code = "ANDROID_DEVICE_DISCONNECTED";
      if (error->error_text && strstr(error->error_text, "Store Full")) code = "ANDROID_STORAGE_FULL";
      if (error->error_text && !message[0]) snprintf(message, sizeof message, "%s", error->error_text);
    }
    LIBMTP_Clear_Errorstack(entry->device);
  }
  if (entry && strcmp(code, "ANDROID_TRANSFER_CANCELLED") != 0 && !device_present(entry->bus, entry->devnum)) {
    code = "ANDROID_DEVICE_DISCONNECTED";
  }
  fail(code, message[0] ? message : code);
}

static void command_devices(void) {
  LIBMTP_raw_device_t *raw = NULL;
  int count = 0;
  LIBMTP_error_number_t status = LIBMTP_Detect_Raw_Devices(&raw, &count);
  if (status != LIBMTP_ERROR_NONE && status != LIBMTP_ERROR_NO_DEVICE_ATTACHED) {
    fail("ANDROID_TRANSFER_FAILED", "Device detection failed");
    return;
  }
  for (int i = 0; i < device_count; i++) devices[i].seen = 0;
  for (int r = 0; r < count; r++) {
    OpenDevice *entry = NULL;
    for (int i = 0; i < device_count; i++) {
      if (devices[i].bus == raw[r].bus_location && devices[i].devnum == raw[r].devnum) entry = &devices[i];
    }
    if (!entry && device_count < MAX_DEVICES) {
      entry = &devices[device_count++];
      memset(entry, 0, sizeof *entry);
      entry->bus = raw[r].bus_location;
      entry->devnum = raw[r].devnum;
      entry->vendor_id = raw[r].device_entry.vendor_id;
      entry->product_id = raw[r].device_entry.product_id;
    }
    if (!entry) continue;
    entry->seen = 1;
    if (!entry->device) {
      entry->device = LIBMTP_Open_Raw_Device_Uncached(&raw[r]);
      entry->open_failures = entry->device ? 0 : entry->open_failures + 1;
      entry->busy = entry->open_failures >= 2;
    }
  }
  free(raw);
  for (int i = device_count - 1; i >= 0; i--) {
    if (!devices[i].seen) release_device(i);
  }

  ok_begin();
  fprintf(out, "{\"mtp\":[");
  int listed = 0;
  for (int i = 0; i < device_count; i++) {
    OpenDevice *entry = &devices[i];
    /* Still connecting after a single failed open: leave it out until the next poll. */
    if (!entry->device && !entry->busy) continue;
    if (listed++) fputc_out(',');
    fprintf(out, "{\"handle\":\"u%" PRIu32 "-%u\",\"vendorId\":%u,\"productId\":%u,\"busy\":%s",
           entry->bus, entry->devnum, entry->vendor_id, entry->product_id, entry->busy ? "true" : "false");
    if (entry->device) {
      char *manufacturer = LIBMTP_Get_Manufacturername(entry->device);
      char *model = LIBMTP_Get_Modelname(entry->device);
      char *serial = LIBMTP_Get_Serialnumber(entry->device);
      char *friendly = LIBMTP_Get_Friendlyname(entry->device);
      fprintf(out, ",\"manufacturer\":"); json_string(out, manufacturer);
      fprintf(out, ",\"model\":"); json_string(out, model);
      fprintf(out, ",\"serial\":"); json_string(out, serial);
      fprintf(out, ",\"friendlyName\":"); json_string(out, friendly);
      fprintf(out, ",\"android\":%s", is_android(entry->device) ? "true" : "false");
      free(manufacturer); free(model); free(serial); free(friendly);
    }
    fputc_out('}');
  }
  fprintf(out, "],\"iphones\":");
  /* iPhones are not MTP devices: find them on the USB bus to explain why they are not listed. */
  int iphones = 0;
  libusb_context *context = NULL;
  if (libusb_init(&context) == 0) {
    libusb_device **list = NULL;
    ssize_t total = libusb_get_device_list(context, &list);
    for (ssize_t i = 0; i < total; i++) {
      struct libusb_device_descriptor descriptor;
      if (libusb_get_device_descriptor(list[i], &descriptor) != 0) continue;
      if (descriptor.idVendor == 0x05ac && descriptor.idProduct >= 0x1290 && descriptor.idProduct <= 0x12ff) iphones++;
    }
    if (total >= 0) libusb_free_device_list(list, 1);
    libusb_exit(context);
  }
  fprintf(out, "%d}", iphones);
  ok_end();
}

static OpenDevice *require_device(const char *handle) {
  OpenDevice *entry = find_device(handle);
  if (!entry) { fail("ANDROID_DEVICE_NOT_FOUND", "Unknown device"); return NULL; }
  if (!entry->device) { fail("ANDROID_DEVICE_BUSY", "Device is held by another program"); return NULL; }
  return entry;
}

static void command_storages(OpenDevice *entry) {
  if (LIBMTP_Get_Storage(entry->device, LIBMTP_STORAGE_SORTBY_NOTSORTED) != 0) {
    fail_device(entry, "ANDROID_TRANSFER_FAILED");
    return;
  }
  ok_begin();
  fputc_out('[');
  int first = 1;
  for (LIBMTP_devicestorage_t *storage = entry->device->storage; storage; storage = storage->next) {
    if (!first) fputc_out(',');
    first = 0;
    /* PTP StorageType: 0x0002 removable ROM, 0x0004 removable RAM. FilesystemType never names FAT. */
    int removable = storage->StorageType == 0x0002 || storage->StorageType == 0x0004;
    fprintf(out, "{\"handle\":\"%" PRIu32 "\",\"label\":", storage->id);
    json_string(out, storage->StorageDescription ? storage->StorageDescription : storage->VolumeIdentifier);
    fprintf(out, ",\"removable\":%s,\"filesystemType\":%u,\"readOnly\":%s,\"capacityBytes\":%" PRIu64 ",\"freeBytes\":%" PRIu64 "}",
           removable ? "true" : "false", storage->FilesystemType, storage->AccessCapability == 0 ? "false" : "true",
           storage->MaxCapacity, storage->FreeSpaceInBytes);
  }
  fputc_out(']');
  ok_end();
}

static void command_list(OpenDevice *entry, uint32_t storage, uint32_t parent) {
  LIBMTP_file_t *files = NULL;
  int listed = -1;
  const char *slow = getenv("TTCUT_MTP_SLOW_LIST");
  if (LIBMTP_TTcut_Get_Files_And_Folders_Fast != NULL && !(slow && strcmp(slow, "1") == 0)) {
    listed = LIBMTP_TTcut_Get_Files_And_Folders_Fast(entry->device, storage, parent, &files);
  }
  LIBMTP_Clear_Errorstack(entry->device);
  if (listed < 0) files = LIBMTP_Get_Files_And_Folders(entry->device, storage, parent);
  if (listed < 0 && !files && LIBMTP_Get_Errorstack(entry->device)) {
    fail_device(entry, "ANDROID_TRANSFER_FAILED");
    return;
  }
  ok_begin();
  fputc_out('[');
  int first = 1;
  while (files) {
    LIBMTP_file_t *next = files->next;
    if (!first) fputc_out(',');
    first = 0;
    fprintf(out, "{\"handle\":\"%" PRIu32 "\",\"name\":", files->item_id);
    json_string(out, files->filename);
    fprintf(out, ",\"isFolder\":%s,\"size\":%" PRIu64 ",\"modifiedAt\":%lld}",
           files->filetype == LIBMTP_FILETYPE_FOLDER ? "true" : "false", files->filesize, (long long)files->modificationdate);
    LIBMTP_destroy_file_t(files);
    files = next;
  }
  fputc_out(']');
  ok_end();
}

typedef struct { struct timespec last; } ProgressState;

static int on_progress(uint64_t const sent, uint64_t const total, void const *const data) {
  ProgressState *state = (ProgressState *)data;
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  long elapsed_ms = (now.tv_sec - state->last.tv_sec) * 1000 + (now.tv_nsec - state->last.tv_nsec) / 1000000;
  if (elapsed_ms >= 200 || sent == total) {
    state->last = now;
    fprintf(out, "{\"id\":%ld,\"progress\":%" PRIu64 ",\"total\":%" PRIu64 "}\n", current_id, sent, total);
    fflush(out);
  }
  return cancel_requested ? 1 : 0;
}

static void command_get(OpenDevice *entry, uint32_t object, const char *destination) {
  ProgressState state = {0};
  LIBMTP_Clear_Errorstack(entry->device);
  if (LIBMTP_Get_File_To_File(entry->device, object, destination, on_progress, &state) != 0) {
    fail_device(entry, "ANDROID_TRANSFER_FAILED");
    return;
  }
  ok_begin(); fprintf(out, "null"); ok_end();
}

/* Writes the device's own thumbnail of an object (never the object itself) to `destination` when
 * it has one of at most `max_bytes`. Replies {"bytes":N}, or null when the device offers none. */
static void command_thumb(OpenDevice *entry, uint32_t object, const char *destination, uint32_t max_bytes) {
  unsigned char *data = NULL;
  unsigned int size = 0;
  LIBMTP_Clear_Errorstack(entry->device);
  int result = LIBMTP_Get_Thumbnail(entry->device, object, &data, &size);
  LIBMTP_Clear_Errorstack(entry->device);
  if (result != 0 || !data || size == 0 || size > max_bytes) {
    free(data);
    if (result != 0 && !device_present(entry->bus, entry->devnum)) { fail("ANDROID_DEVICE_DISCONNECTED", "Device gone"); return; }
    ok_begin(); fprintf(out, "null"); ok_end();
    return;
  }
  int fd = open(destination, O_WRONLY | O_CREAT | O_EXCL, 0600);
  ssize_t written = fd >= 0 ? write(fd, data, size) : -1;
  free(data);
  if (fd < 0 || written != (ssize_t)size || close(fd) != 0) {
    if (fd >= 0) unlink(destination);
    fail("ANDROID_TRANSFER_FAILED", "Thumbnail write failed");
    return;
  }
  ok_begin(); fprintf(out, "{\"bytes\":%u}", size); ok_end();
}

/* Writes at most `length` bytes of an object from `offset` to a new file at `destination` with
 * GetPartialObject64. Covers use it to read a video's index and first frame, never the whole
 * video. Replies {"bytes":N}; N is short only at the end of the object. */
#define MAX_RANGE_BYTES (4u * 1024u * 1024u)
static void command_range(OpenDevice *entry, uint32_t object, uint64_t offset, uint32_t length, const char *destination) {
  if (length == 0 || length > MAX_RANGE_BYTES) { fail("ANDROID_TRANSFER_FAILED", "Invalid range"); return; }
  unsigned char *data = NULL;
  unsigned int size = 0;
  LIBMTP_Clear_Errorstack(entry->device);
  if (LIBMTP_GetPartialObject(entry->device, object, offset, length, &data, &size) != 0 || size > length) {
    free(data);
    fail_device(entry, "ANDROID_TRANSFER_FAILED");
    return;
  }
  int fd = open(destination, O_WRONLY | O_CREAT | O_EXCL, 0600);
  ssize_t written = fd >= 0 && size ? write(fd, data, size) : 0;
  free(data);
  if (fd < 0 || written != (ssize_t)size || close(fd) != 0) {
    if (fd >= 0) unlink(destination);
    fail("ANDROID_TRANSFER_FAILED", "Range write failed");
    return;
  }
  ok_begin(); fprintf(out, "{\"bytes\":%u}", size); ok_end();
}

static LIBMTP_filetype_t file_type(const char *name) {
  const char *dot = strrchr(name, '.');
  if (dot && strcasecmp(dot, ".mp4") == 0) return LIBMTP_FILETYPE_MP4;
  if (dot && strcasecmp(dot, ".mov") == 0) return LIBMTP_FILETYPE_QT;
  return LIBMTP_FILETYPE_UNKNOWN;
}

static void command_put(OpenDevice *entry, uint32_t storage, uint32_t parent, const char *name, const char *source) {
  struct stat info;
  if (stat(source, &info) != 0 || !S_ISREG(info.st_mode)) { fail("ANDROID_SOURCE_CHANGED", "Source missing"); return; }
  LIBMTP_file_t *file = LIBMTP_new_file_t();
  file->filename = strdup(name);
  file->filesize = (uint64_t)info.st_size;
  file->filetype = file_type(name);
  file->parent_id = parent;
  file->storage_id = storage;
  ProgressState state = {0};
  LIBMTP_Clear_Errorstack(entry->device);
  int status = LIBMTP_Send_File_From_File(entry->device, source, file, on_progress, &state);
  uint32_t item = file->item_id;
  LIBMTP_destroy_file_t(file);
  if (status != 0) { fail_device(entry, "ANDROID_TRANSFER_FAILED"); return; }
  ok_begin(); fprintf(out, "\"%" PRIu32 "\"", item); ok_end();
}

static void command_mkdir(OpenDevice *entry, uint32_t storage, uint32_t parent, char *name) {
  LIBMTP_Clear_Errorstack(entry->device);
  uint32_t folder = LIBMTP_Create_Folder(entry->device, name, parent, storage);
  if (folder == 0) { fail_device(entry, "ANDROID_FOLDER_UNWRITABLE"); return; }
  ok_begin(); fprintf(out, "\"%" PRIu32 "\"", folder); ok_end();
}

static void command_delete(OpenDevice *entry, uint32_t object) {
  LIBMTP_Clear_Errorstack(entry->device);
  if (LIBMTP_Delete_Object(entry->device, object) != 0) { fail_device(entry, "ANDROID_TRANSFER_FAILED"); return; }
  ok_begin(); fprintf(out, "null"); ok_end();
}

static void command_close(const char *handle) {
  for (int i = 0; i < device_count; i++) {
    char current[32];
    snprintf(current, sizeof current, "u%" PRIu32 "-%u", devices[i].bus, devices[i].devnum);
    if (strcmp(current, handle) == 0) { release_device(i); break; }
  }
  ok_begin(); fprintf(out, "null"); ok_end();
}

int main(void) {
  struct sigaction action;
  memset(&action, 0, sizeof action);
  action.sa_handler = on_cancel;
  sigaction(SIGUSR1, &action, NULL);
  signal(SIGPIPE, SIG_IGN);
  int protocol_fd = dup(STDOUT_FILENO);
  if (protocol_fd < 0 || dup2(STDERR_FILENO, STDOUT_FILENO) < 0 || !(out = fdopen(protocol_fd, "w"))) return 2;
  LIBMTP_Init();
  fprintf(out, "{\"ready\":true,\"libmtp\":\"%s\"}\n", LIBMTP_VERSION_STRING);
  fflush(out);

  char *line = NULL;
  size_t capacity = 0;
  ssize_t length;
  while ((length = getline(&line, &capacity, stdin)) > 0) {
    while (length > 0 && (line[length - 1] == '\n' || line[length - 1] == '\r')) line[--length] = '\0';
    char *args[MAX_ARGS + 2];
    int argc = 0;
    for (char *token = strtok(line, "\t"); token && argc < MAX_ARGS + 2; token = strtok(NULL, "\t")) {
      percent_decode(token);
      args[argc++] = token;
    }
    if (argc < 2) continue;
    current_id = strtol(args[0], NULL, 10);
    const char *command = args[1];
    uint32_t a = 0, b = 0, c = 0;
    uint64_t offset = 0;
    OpenDevice *entry = NULL;
    if (strcmp(command, "devices") == 0) command_devices();
    else if (strcmp(command, "storages") == 0 && argc == 3) { if ((entry = require_device(args[2]))) command_storages(entry); }
    else if (strcmp(command, "list") == 0 && argc == 5 && parse_u32(args[3], &a) && parse_u32(args[4], &b)) {
      if ((entry = require_device(args[2]))) command_list(entry, a, b);
    }
    else if (strcmp(command, "get") == 0 && argc == 5 && parse_u32(args[3], &a)) {
      if ((entry = require_device(args[2]))) command_get(entry, a, args[4]);
    }
    else if (strcmp(command, "put") == 0 && argc == 7 && parse_u32(args[3], &a) && parse_u32(args[4], &b)) {
      if ((entry = require_device(args[2]))) command_put(entry, a, b, args[5], args[6]);
    }
    else if (strcmp(command, "mkdir") == 0 && argc == 6 && parse_u32(args[3], &a) && parse_u32(args[4], &b)) {
      if ((entry = require_device(args[2]))) command_mkdir(entry, a, b, args[5]);
    }
    else if (strcmp(command, "delete") == 0 && argc == 4 && parse_u32(args[3], &c)) {
      if ((entry = require_device(args[2]))) command_delete(entry, c);
    }
    else if (strcmp(command, "thumb") == 0 && argc == 6 && parse_u32(args[3], &a) && parse_u32(args[5], &b)) {
      if ((entry = require_device(args[2]))) command_thumb(entry, a, args[4], b);
    }
    else if (strcmp(command, "range") == 0 && argc == 7 && parse_u32(args[3], &a) && parse_u64(args[4], &offset) && parse_u32(args[5], &b)) {
      if ((entry = require_device(args[2]))) command_range(entry, a, offset, b, args[6]);
    }
    else if (strcmp(command, "close") == 0 && argc == 3) command_close(args[2]);
    else fail("ANDROID_TRANSFER_FAILED", "Invalid request");
    /* Cleared after, not before, a command: Electron signals only while a request is pending,
     * so a SIGUSR1 that lands before the helper reads that request still cancels it. */
    cancel_requested = 0;
  }
  while (device_count > 0) release_device(device_count - 1);
  free(line);
  return 0;
}
