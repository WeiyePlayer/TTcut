// Windows Portable Devices backend for the serial TTcut MTP helper protocol.
#define NOMINMAX
#include <windows.h>
#include <PortableDeviceApi.h>
#include <PortableDevice.h>
#include <propvarutil.h>
#include <wrl/client.h>
#include <WpdMtpExtensions.h>
#include <algorithm>
#include <iostream>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;
using std::string;
using std::wstring;
using std::to_string;
using Args = std::vector<wstring>;
using Values = ComPtr<IPortableDeviceValues>;
using TaskString = std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)>;

struct Failure { const char* code; HRESULT hr = E_FAIL; };
void check(HRESULT hr, const char* fallback = "ANDROID_TRANSFER_FAILED") {
    if (SUCCEEDED(hr)) return;
    if (hr == HRESULT_FROM_WIN32(ERROR_DISK_FULL) || hr == STG_E_MEDIUMFULL)
        throw Failure{"ANDROID_STORAGE_FULL", hr};
    if (hr == HRESULT_FROM_WIN32(ERROR_BUSY) || hr == HRESULT_FROM_WIN32(ERROR_SHARING_VIOLATION))
        throw Failure{"ANDROID_DEVICE_BUSY", hr};
    if (hr == HRESULT_FROM_WIN32(ERROR_DEVICE_NOT_CONNECTED) || hr == HRESULT_FROM_WIN32(ERROR_NOT_READY)
        || hr == RPC_E_DISCONNECTED || hr == HRESULT_FROM_WIN32(ERROR_GEN_FAILURE))
        throw Failure{"ANDROID_DEVICE_DISCONNECTED", hr};
    throw Failure{fallback, hr};
}

template<class T> ComPtr<T> create(REFCLSID cls) {
    ComPtr<T> obj;
    check(CoCreateInstance(cls, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&obj)));
    return obj;
}

wstring decode(const string& field) {
    string bytes;
    for (size_t i = 0; i < field.size(); ++i) {
        if (field[i] == '%') {
            if (i + 2 >= field.size()) throw Failure{"ANDROID_TRANSFER_FAILED"};
            bytes += char(std::stoi(field.substr(i + 1, 2), nullptr, 16));
            i += 2;
        } else bytes += field[i];
    }
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes.data(), int(bytes.size()), nullptr, 0);
    wstring out(n, 0);
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes.data(), int(bytes.size()), out.data(), n);
    return out;
}

// Escape UTF-16 code units, including both halves of supplementary characters.
string json(const wstring& value) {
    string result = "\"";
    for (auto c : value) {
        if (c >= 32 && c < 127 && c != '"' && c != '\\') result += char(c);
        else {
            char buf[7];
            sprintf_s(buf, "\\u%04x", unsigned(c));
            result += buf;
        }
    }
    return result + "\"";
}

string narrow(const wstring& value) {
    int n = WideCharToMultiByte(CP_UTF8, 0, value.data(), int(value.size()), nullptr, 0, nullptr, nullptr);
    string out(n, 0);
    WideCharToMultiByte(CP_UTF8, 0, value.data(), int(value.size()), out.data(), n, nullptr, nullptr);
    return out;
}
// Diagnostics for the app log. Electron forwards only stderr lines with this prefix.
void diag(const string& line) {
    std::cerr << "ttcut: " << line << std::endl;
}
string hex(HRESULT hr) {
    char buf[11];
    sprintf_s(buf, "0x%08lx", static_cast<unsigned long>(hr));
    return buf;
}

struct Array {
    string data = "[";
    void add(const string& item) { if (data.size() > 1) data += ','; data += item; }
    string finish() const { return data + "]"; }
};

wstring str(const Values& v, REFPROPERTYKEY k) {
    LPWSTR p = nullptr;
    if (FAILED(v->GetStringValue(k, &p)) || !p) return {};
    TaskString holder(p, CoTaskMemFree);
    return p;
}
ULONG number(const Values& v, REFPROPERTYKEY k) {
    ULONG n = 0;
    v->GetUnsignedIntegerValue(k, &n);
    return n;
}
string bytes(const Values& v, REFPROPERTYKEY k, string fallback = "0") {
    ULONGLONG n = 0;
    return SUCCEEDED(v->GetUnsignedLargeIntegerValue(k, &n)) ? to_string(n) : fallback;
}
bool matches(const Values& v, REFPROPERTYKEY k, REFGUID type) {
    GUID id{};
    return SUCCEEDED(v->GetGuidValue(k, &id)) && id == type;
}
long long modified(const Values& v) {
    PROPVARIANT p{};
    FILETIME ft{}, utc{};
    if (FAILED(v->GetValue(WPD_OBJECT_DATE_MODIFIED, &p))) return 0;
    if (p.vt == VT_DATE) {
        SYSTEMTIME st{};
        if (VariantTimeToSystemTime(p.date, &st) && SystemTimeToFileTime(&st, &ft))
            LocalFileTimeToFileTime(&ft, &utc);
    } else if (p.vt == VT_FILETIME) utc = p.filetime;
    PropVariantClear(&p);
    ULARGE_INTEGER ticks{};
    ticks.LowPart = utc.dwLowDateTime;
    ticks.HighPart = utc.dwHighDateTime;
    return std::max(0LL, static_cast<long long>(ticks.QuadPart / 10000000) - 11644473600LL);
}


void appendId(IPortableDevicePropVariantCollection* ids, const wstring& value) {
    PROPVARIANT id{};
    check(InitPropVariantFromString(value.c_str(), &id));
    auto hr = ids->Add(&id);
    PropVariantClear(&id);
    check(hr);
}
// Android GetObjectPropList returns a little-endian count followed by typed values.
struct Reader {
    std::vector<BYTE> data;
    size_t pos = 0;
    template<class T> T next() {
        if (data.size() - pos < sizeof(T)) throw Failure{"ANDROID_TRANSFER_FAILED"};
        T n;
        memcpy(&n, data.data() + pos, sizeof(T));
        pos += sizeof(T);
        return n;
    }
    wstring text() {
        auto count = next<BYTE>();
        wstring value;
        for (int i = 0; i < count; ++i) {
            auto ch = next<wchar_t>();
            if (i + 1 < count) value += ch;
            else if (ch) throw Failure{"ANDROID_TRANSFER_FAILED"};
        }
        return value;
    }
};

long long mtpTime(const wstring& date) {
    SYSTEMTIME st{};
    FILETIME local{}, utc{};
    if (swscanf_s(date.c_str(), L"%4hu%2hu%2huT%2hu%2hu%2hu", &st.wYear, &st.wMonth, &st.wDay,
                  &st.wHour, &st.wMinute, &st.wSecond) != 6 || !SystemTimeToFileTime(&st, &local)) return 0;
    if (date.back() == L'Z') utc = local;
    else if (!LocalFileTimeToFileTime(&local, &utc)) return 0;
    ULARGE_INTEGER ticks{};
    ticks.LowPart = utc.dwLowDateTime;
    ticks.HighPart = utc.dwHighDateTime;
    return static_cast<long long>(ticks.QuadPart / 10000000) - 11644473600LL;
}

struct Entry {
    wstring name;
    bool folder = false;
    ULONGLONG size = 0;
    long long time = 0;
    string serialize(const wstring& id) const {
        return "{\"handle\":" + json(id) + ",\"name\":" + json(name)
            + ",\"isFolder\":" + (folder ? "true" : "false")
            + ",\"size\":" + to_string(size) + ",\"modifiedAt\":" + to_string(time) + "}";
    }
};

ULONG objectNumber(const wstring& id) {
    ULONG value = 0;
    int end = 0;
    if (swscanf_s(id.c_str(), L"o%8lx%n", &value, &end) != 1 || end != int(id.size()) || !value || value == ULONG_MAX)
        throw Failure{"ANDROID_TRANSFER_FAILED"};
    return value;
}
struct Device {
    ComPtr<IPortableDevice> device = create<IPortableDevice>(CLSID_PortableDeviceFTM);
    ComPtr<IPortableDeviceContent> content;
    ComPtr<IPortableDeviceProperties> props;
    wstring handle;
    string description;

    Device(const wstring& path, const wstring& token, unsigned vid) : handle(token) {
        auto client = create<IPortableDeviceValues>(CLSID_PortableDeviceValues);
        check(client->SetStringValue(WPD_CLIENT_NAME, L"TTcut"));
        check(device->Open(path.c_str(), client.Get()), "ANDROID_DEVICE_BUSY");
        check(device->Content(&content));
        check(content->Properties(&props));
        auto v = values(WPD_DEVICE_OBJECT_ID);
        auto protocol = str(v, WPD_DEVICE_PROTOCOL);
        auto model = str(v, WPD_DEVICE_MODEL);
        auto make = str(v, WPD_DEVICE_MANUFACTURER);
        auto type = number(v, WPD_DEVICE_TYPE);
        bool android = protocol.find(L"MTP") != wstring::npos && type == WPD_DEVICE_TYPE_PHONE;
        description = "{\"handle\":" + json(handle) + ",\"vendorId\":" + to_string(vid)
            + ",\"manufacturer\":" + json(make) + ",\"model\":" + json(model)
            + ",\"friendlyName\":" + json(str(v, WPD_DEVICE_FRIENDLY_NAME))
            + ",\"serial\":" + json(str(v, WPD_DEVICE_SERIAL_NUMBER))
            + ",\"busy\":false,\"android\":" + (android ? "true" : "false") + "}";
    }
    ~Device() { device->Close(); }

    Values values(const wstring& id, IPortableDeviceKeyCollection* keys = nullptr) {
        Values v;
        check(props->GetValues(id.c_str(), keys, &v));
        return v;
    }

    template<class F> void children(const wstring& parent, F visit) {
        ComPtr<IEnumPortableDeviceObjectIDs> enumerator;
        check(content->EnumObjects(0, parent.c_str(), nullptr, &enumerator));
        for (;;) {
            LPWSTR batch[128]{};
            DWORD count = 0;
            auto hr = enumerator->Next(128, batch, &count);
            std::vector<TaskString> holders;
            for (DWORD i = 0; i < count; ++i) holders.emplace_back(batch[i], CoTaskMemFree);
            check(hr);
            for (const auto& id : holders) visit(wstring(id.get()));
            if (!count || hr == S_FALSE) break;
        }
    }

    string storages() {
        Array result;
        children(WPD_DEVICE_OBJECT_ID, [&](const wstring& id) {
            auto v = values(id);
            if (!matches(v, WPD_FUNCTIONAL_OBJECT_CATEGORY, WPD_FUNCTIONAL_CATEGORY_STORAGE)) return;
            auto label = str(v, WPD_STORAGE_DESCRIPTION);
            if (label.empty()) label = str(v, WPD_OBJECT_NAME);
            auto type = number(v, WPD_STORAGE_TYPE);
            result.add("{\"handle\":" + json(id) + ",\"label\":" + json(label)
                + ",\"removable\":" + (type == WPD_STORAGE_TYPE_REMOVABLE_RAM ? "true" : "false")
                + ",\"readOnly\":" + (number(v, WPD_STORAGE_ACCESS_CAPABILITY) ? "true" : "false")
                + ",\"filesystem\":" + json(str(v, WPD_STORAGE_FILE_SYSTEM_TYPE))
                + ",\"capacityBytes\":" + bytes(v, WPD_STORAGE_CAPACITY)
                + ",\"freeBytes\":" + bytes(v, WPD_STORAGE_FREE_SPACE_IN_BYTES, "null") + "}");
        });
        return result.finish();
    }

Values command(REFPROPERTYKEY key, Values input) {
        check(input->SetGuidValue(WPD_PROPERTY_COMMON_COMMAND_CATEGORY, key.fmtid));
        check(input->SetUnsignedIntegerValue(WPD_PROPERTY_COMMON_COMMAND_ID, key.pid));
        Values output;
        check(device->SendCommand(0, input.Get(), &output));
        HRESULT status;
        check(output->GetErrorValue(WPD_PROPERTY_COMMON_HRESULT, &status));
        check(status);
        return output;
    }

    // One MTP operation with a data phase from the device, sent through the WPD pass-through.
    // These go straight to the phone and do not depend on the driver's object cache.
    std::vector<BYTE> readOperation(ULONG code, std::initializer_list<ULONG> values, ULONGLONG limit) {
        auto input = create<IPortableDeviceValues>(CLSID_PortableDeviceValues);
        auto params = create<IPortableDevicePropVariantCollection>(CLSID_PortableDevicePropVariantCollection);
        for (ULONG n : values) {
            PROPVARIANT p{};
            p.vt = VT_UI4;
            p.ulVal = n;
            check(params->Add(&p));
        }
        check(input->SetUnsignedIntegerValue(WPD_PROPERTY_MTP_EXT_OPERATION_CODE, code));
        check(input->SetIPortableDevicePropVariantCollectionValue(WPD_PROPERTY_MTP_EXT_OPERATION_PARAMS, params.Get()));
        auto start = command(WPD_COMMAND_MTP_EXT_EXECUTE_COMMAND_WITH_DATA_TO_READ, input);
        auto context = str(start, WPD_PROPERTY_MTP_EXT_TRANSFER_CONTEXT);
        auto end = create<IPortableDeviceValues>(CLSID_PortableDeviceValues);
        check(end->SetStringValue(WPD_PROPERTY_MTP_EXT_TRANSFER_CONTEXT, context.c_str()));
        std::vector<BYTE> data;
        try {
            ULONGLONG size = 0;
            check(start->GetUnsignedLargeIntegerValue(WPD_PROPERTY_MTP_EXT_TRANSFER_TOTAL_DATA_SIZE, &size));
            if (size > limit) throw Failure{"ANDROID_TRANSFER_FAILED"};
            auto optimal = number(start, WPD_PROPERTY_MTP_EXT_OPTIMAL_TRANSFER_BUFFER_SIZE);
            while (data.size() < size) {
                auto read = create<IPortableDeviceValues>(CLSID_PortableDeviceValues);
                check(read->SetStringValue(WPD_PROPERTY_MTP_EXT_TRANSFER_CONTEXT, context.c_str()));
                auto n = std::min(DWORD(size - data.size()), optimal ? optimal : 65536UL);
                std::vector<BYTE> buffer(n);
                check(read->SetUnsignedIntegerValue(WPD_PROPERTY_MTP_EXT_TRANSFER_NUM_BYTES_TO_READ, n));
                check(read->SetBufferValue(WPD_PROPERTY_MTP_EXT_TRANSFER_DATA, buffer.data(), n));
                auto result = command(WPD_COMMAND_MTP_EXT_READ_DATA, read);
                BYTE* ptr = nullptr;
                DWORD got = 0;
                check(result->GetBufferValue(WPD_PROPERTY_MTP_EXT_TRANSFER_DATA, &ptr, &got));
                std::unique_ptr<BYTE, decltype(&CoTaskMemFree)> holder(ptr, CoTaskMemFree);
                auto actual = number(result, WPD_PROPERTY_MTP_EXT_TRANSFER_NUM_BYTES_READ);
                if (!actual || actual > got || actual > n) throw Failure{"ANDROID_TRANSFER_FAILED"};
                data.insert(data.end(), ptr, ptr + actual);
            }
        } catch (...) {
            command(WPD_COMMAND_MTP_EXT_END_DATA_TRANSFER, end);
            throw;
        }
        auto result = command(WPD_COMMAND_MTP_EXT_END_DATA_TRANSFER, end);
        if (number(result, WPD_PROPERTY_MTP_EXT_RESPONSE_CODE) != 0x2001) throw Failure{"ANDROID_TRANSFER_FAILED"};
        return data;
    }
    std::vector<BYTE> propertyList(ULONG parent, ULONG property) {
        return readOperation(0x9805, {parent, 0UL, property, 0UL, 1UL}, 32 * 1024 * 1024);
    }
    // Children of an MTP folder as the phone reports them now (GetObjectPropList, file names).
    std::set<ULONG> deviceChildren(ULONG parent) {
        Reader r{propertyList(parent, 0xdc07)};
        std::set<ULONG> handles;
        for (ULONG i = 0, count = r.next<ULONG>(); i < count; ++i) {
            auto id = r.next<ULONG>();
            if (r.next<USHORT>() != 0xdc07 || r.next<USHORT>() != 0xffff) throw Failure{"ANDROID_TRANSFER_FAILED"};
            r.text();
            if (id != parent) handles.insert(id);
        }
        if (r.pos != r.data.size()) throw Failure{"ANDROID_TRANSFER_FAILED"};
        return handles;
    }
    // ParentObject of an MTP object, 0 for the storage root.
    ULONG deviceParent(ULONG handle) {
        Reader r{readOperation(0x9803, {handle, 0xdc0bUL}, 64)};
        auto parent = r.next<ULONG>();
        if (r.pos != r.data.size()) throw Failure{"ANDROID_TRANSFER_FAILED"};
        return parent;
    }
// Match each property against WPD enumeration before trusting the MTP handle mapping.
    // The phone is authoritative: an object WPD still enumerates but the phone no longer reports
    // (for example right after a delete) is left out instead of being queried through the driver.
    string fastList(const wstring& parent, const Args& ids) {
        const auto handle = objectNumber(parent);
        std::map<ULONG, Entry> entries;
        for (const auto& id : ids) entries.emplace(objectNumber(id), Entry{});
        if (entries.size() != ids.size()) throw Failure{"ANDROID_TRANSFER_FAILED"};
        std::set<ULONG> present;
        bool first = true;
        for (auto property : {0xdc07, 0xdc04, 0xdc02, 0xdc09}) {
            Reader r{propertyList(handle, property)};
            auto count = r.next<ULONG>();
            std::set<ULONG> seen;
            for (ULONG i = 0; i < count; ++i) {
                auto id = r.next<ULONG>();
                if (r.next<USHORT>() != property) throw Failure{"ANDROID_TRANSFER_FAILED"};
                auto type = r.next<USHORT>();
                Entry ignored;
                if (id != handle && (!entries.count(id) || !seen.insert(id).second)) throw Failure{"ANDROID_TRANSFER_FAILED"};
                auto& entry = id == handle ? ignored : entries.at(id);
                if (property == 0xdc07 && type == 0xffff) entry.name = r.text();
                else if (property == 0xdc04 && type == 8) entry.size = r.next<ULONGLONG>();
                else if (property == 0xdc02 && type == 4) entry.folder = r.next<USHORT>() == 0x3001;
                else if (property == 0xdc09 && type == 0xffff) entry.time = mtpTime(r.text());
                else throw Failure{"ANDROID_TRANSFER_FAILED"};
            }
            if (r.pos != r.data.size() || (!first && seen != present)) throw Failure{"ANDROID_TRANSFER_FAILED"};
            present = seen;
            first = false;
        }
        // Nothing matched at all: the handle mapping cannot be confirmed, so let WPD answer.
        if (present.empty()) throw Failure{"ANDROID_TRANSFER_FAILED"};
        if (present.size() != ids.size())
            diag("list " + narrow(parent) + " left out " + to_string(ids.size() - present.size()) + " objects the phone no longer reports");
        Array result;
        for (const auto& id : ids)
            if (present.count(objectNumber(id))) result.add(entries.at(objectNumber(id)).serialize(id));
        return result.finish();
    }
    string list(const wstring& parent) {
        Array result;
        auto keys = create<IPortableDeviceKeyCollection>(CLSID_PortableDeviceKeyCollection);
        for (auto key : {WPD_OBJECT_ID, WPD_OBJECT_ORIGINAL_FILE_NAME, WPD_OBJECT_NAME, WPD_OBJECT_CONTENT_TYPE,
                         WPD_OBJECT_DATE_MODIFIED, WPD_OBJECT_SIZE}) check(keys->Add(key));
        Args ids;
        children(parent, [&](const wstring& id) { ids.push_back(id); });
        wchar_t slow[2]{};
        GetEnvironmentVariableW(L"TTCUT_MTP_SLOW_LIST", slow, 2);
        if (!ids.empty() && !parent.empty() && parent.front() == L'o' && slow[0] != L'1') {
            try { return fastList(parent, ids); }
            catch (const Failure&) { /* Unsupported operation or changed listing: use WPD. */ }
        }
        bool queryFolderTime = !parent.empty() && parent.front() == L'o';
        for (const auto& id : ids) {
            Values v;
            auto hr = props->GetValues(id.c_str(), keys.Get(), &v);
            // Deleted since the driver enumerated it: skip it rather than fail the folder.
            if (hr == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) || hr == HRESULT_FROM_WIN32(ERROR_NOT_FOUND)) continue;
            check(hr);
            auto name = str(v, WPD_OBJECT_ORIGINAL_FILE_NAME);
            if (name.empty()) name = str(v, WPD_OBJECT_NAME);
            Entry entry{name, matches(v, WPD_OBJECT_CONTENT_TYPE, WPD_CONTENT_TYPE_FOLDER)};
            v->GetUnsignedLargeIntegerValue(WPD_OBJECT_SIZE, &entry.size);
            entry.time = modified(v);
            // WPD can retain the folder's old timestamp after a child is written or
            // deleted. Ask the phone for DateModified (GetObjectPropValue).
            if (entry.folder && queryFolderTime) {
                try {
                    Reader date{readOperation(0x9803, {objectNumber(id), 0xdc09UL}, 1024)};
                    const auto current = mtpTime(date.text());
                    if (current && date.pos == date.data.size()) entry.time = current;
                } catch (const Failure&) {
                    // Some devices only support the WPD property interface.
                    queryFolderTime = false;
                }
            }
            result.add(entry.serialize(id));
        }
        return result.finish();
    }

    string execute(const Args& args, int request);
};

// WPD identifiers are scoped to an open connection. Never reuse them after a helper restart.
std::map<wstring, std::unique_ptr<Device>> devices;
string enumerate() {
    auto manager = create<IPortableDeviceManager>(CLSID_PortableDeviceManager);
    DWORD count = 0;
    check(manager->GetDevices(nullptr, &count));
    std::vector<LPWSTR> paths(count);
    if (count) check(manager->GetDevices(paths.data(), &count));
    Array result;
    int iphones = 0;
    static unsigned sequence = 0;
    std::set<wstring> present;
    for (auto p : paths) {
        TaskString holder(p, CoTaskMemFree);
        if (!p) continue;
        wstring path(p);
        unsigned vid = 0;
        wstring lower = path;
        std::transform(lower.begin(), lower.end(), lower.begin(), towlower);
        if (swscanf_s(lower.c_str(), L"\\\\?\\usb#vid_%4x", &vid) != 1) continue;
        if (vid == 0x05ac) { ++iphones; continue; }
        present.insert(path);
        if (!devices.count(path)) {
            auto token = std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(++sequence);
            try { devices.emplace(path, std::make_unique<Device>(path, token, vid)); }
            catch (const Failure&) {
                result.add("{\"handle\":" + json(token) + ",\"busy\":true}");
                continue;
            }
        }
        result.add(devices.at(path)->description);
    }
    for (auto it = devices.begin(); it != devices.end();)
        if (!present.count(it->first)) it = devices.erase(it); else ++it;
    return "{\"mtp\":" + result.finish() + ",\"iphones\":" + to_string(iphones) + "}";
}

Values objectProperties(const wstring& parent, const wstring& name, bool folder) {
    if (name.empty() || name == L"." || name == L".." || name.find_first_of(L"/\\") != wstring::npos)
        throw Failure{"ANDROID_FOLDER_UNWRITABLE"};
    auto v = create<IPortableDeviceValues>(CLSID_PortableDeviceValues);
    check(v->SetStringValue(WPD_OBJECT_PARENT_ID, parent.c_str()));
    check(v->SetStringValue(WPD_OBJECT_NAME, name.c_str()));
    check(v->SetStringValue(WPD_OBJECT_ORIGINAL_FILE_NAME, name.c_str()));
    check(v->SetGuidValue(WPD_OBJECT_CONTENT_TYPE, folder ? WPD_CONTENT_TYPE_FOLDER : WPD_CONTENT_TYPE_VIDEO));
    check(v->SetGuidValue(WPD_OBJECT_FORMAT, folder ? WPD_OBJECT_FORMAT_PROPERTIES_ONLY : WPD_OBJECT_FORMAT_MP4));
    return v;
}

// Requests are strictly serial. The only additional line during a transfer is its cancellation.
void checkCancel(int request) {
    DWORD available = 0;
    if (!PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE), nullptr, 0, nullptr, &available, nullptr))
        throw Failure{"ANDROID_TRANSFER_CANCELLED"};
    if (available) {
        string line;
        if (!std::getline(std::cin, line) || line == "0\tcancel\t" + to_string(request))
            throw Failure{"ANDROID_TRANSFER_CANCELLED"};
    }
}

struct LocalFile {
    HANDLE handle;
    LocalFile(const wstring& path, bool upload) {
        handle = CreateFileW(path.c_str(), upload ? GENERIC_READ : GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                             upload ? OPEN_EXISTING : CREATE_NEW, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
        if (handle == INVALID_HANDLE_VALUE) check(HRESULT_FROM_WIN32(GetLastError()));
    }
    ~LocalFile() { CloseHandle(handle); }

    void transfer(IStream* remote, bool upload, int request, DWORD optimal) {
        std::vector<BYTE> buf(std::clamp<DWORD>(optimal, 65536, 4 * 1024 * 1024));
        ULONGLONG total = 0, last = 0;
        for (;;) {
            checkCancel(request);
            DWORD n = 0, written = 0;
            if (upload) {
                if (!ReadFile(handle, buf.data(), DWORD(buf.size()), &n, nullptr)) check(HRESULT_FROM_WIN32(GetLastError()));
                if (!n) break;
                check(remote->Write(buf.data(), n, &written));
            } else {
                check(remote->Read(buf.data(), ULONG(buf.size()), &n));
                if (!n) break;
                if (!WriteFile(handle, buf.data(), n, &written, nullptr)) check(HRESULT_FROM_WIN32(GetLastError()));
            }
            if (written != n) throw Failure{"ANDROID_TRANSFER_FAILED"};
            total += n;
            auto now = GetTickCount64();
            if (!last || now - last >= 150) {
                std::cout << "{\"id\":" << request << ",\"progress\":" << total << "}" << std::endl;
                last = now;
            }
        }
        checkCancel(request);
    }
};
string Device::execute(const Args& a, int request) {
    const auto& cmd = a.at(1);
    if (cmd == L"storages") return storages();
    if (cmd == L"list") return list(a.at(4) == L"4294967295" ? a.at(3) : a.at(4));
    if (cmd == L"mkdir") {
        auto v = objectProperties(a.at(4) == L"4294967295" ? a.at(3) : a.at(4), a.at(5), true);
        LPWSTR id = nullptr;
        check(content->CreateObjectWithPropertiesOnly(v.Get(), &id), "ANDROID_FOLDER_UNWRITABLE");
        TaskString holder(id, CoTaskMemFree);
        return json(id);
    }
    if (cmd == L"delete") {
        // Confirm on the phone itself, through MTP pass-through, rather than by enumerating the
        // folder through the driver again: a driver that stalls after a delete must not leave the
        // result unknown. Root objects (parent 0) are only checked through WPD's own result.
        const auto handle = objectNumber(a.at(3));
        ULONG parent = 0;
        try { parent = deviceParent(handle); }
        catch (const Failure&) { diag("delete " + narrow(a.at(3)) + " parent unavailable"); }
        auto ids = create<IPortableDevicePropVariantCollection>(CLSID_PortableDevicePropVariantCollection);
        appendId(ids.Get(), a.at(3));
        ComPtr<IPortableDevicePropVariantCollection> results;
        auto hr = content->Delete(PORTABLE_DEVICE_DELETE_NO_RECURSION, ids.Get(), &results);
        HRESULT item = hr;
        PROPVARIANT status{};
        if (hr == S_OK && results && SUCCEEDED(results->GetAt(0, &status))) {
            if (status.vt == VT_ERROR) item = status.scode;
            PropVariantClear(&status);
        }
        diag("delete " + narrow(a.at(3)) + " " + hex(hr) + " item " + hex(item));
        if (hr != S_OK || FAILED(item)) throw Failure{"ANDROID_WRITE_UNCONFIRMED", FAILED(item) ? item : hr};
        if (!parent) return "{\"confirmed\":false}";
        std::set<ULONG> remaining;
        try { remaining = deviceChildren(parent); }
        catch (const Failure&) { return "{\"confirmed\":false}"; }
        if (remaining.count(handle)) throw Failure{"ANDROID_WRITE_UNCONFIRMED"};
        return "{\"confirmed\":true}";
    }
    if (cmd == L"range") {
        // GetPartialObject64: at most a cover's worth of bytes, never a whole video.
        const ULONGLONG offset = std::stoull(a.at(4));
        const ULONG length = std::stoul(a.at(5));
        if (!length || length > 4UL * 1024 * 1024) throw Failure{"ANDROID_TRANSFER_FAILED"};
        auto data = readOperation(0x95c1, {objectNumber(a.at(3)), ULONG(offset & 0xffffffffULL), ULONG(offset >> 32), length}, length);
        LocalFile file(a.at(6), false);
        DWORD written = 0;
        if (!data.empty() && (!WriteFile(file.handle, data.data(), DWORD(data.size()), &written, nullptr) || written != data.size()))
            throw Failure{"ANDROID_TRANSFER_FAILED"};
        return "{\"bytes\":" + to_string(data.size()) + "}";
    }
    ComPtr<IStream> stream;
    DWORD optimal = 0;
    if (cmd == L"thumb") {
        // Only request the device's thumbnail. Never fall back to the video stream.
        const ULONG limit = std::min(std::stoul(a.at(5)), 1024UL * 1024);
        ComPtr<IPortableDeviceResources> resources;
        check(content->Transfer(&resources));
        if (!limit || FAILED(resources->GetStream(a.at(3).c_str(), WPD_RESOURCE_THUMBNAIL,
                                                   STGM_READ, &optimal, &stream))) return "null";
        std::vector<BYTE> image(limit + 1);
        DWORD total = 0;
        while (total <= limit) {
            DWORD got = 0;
            auto hr = stream->Read(image.data() + total, std::min(65536UL, limit + 1 - total), &got);
            if (FAILED(hr)) return "null";
            total += got;
            if (hr == S_FALSE || !got) break;
        }
        if (!total || total > limit) return "null";
        LocalFile file(a.at(4), false);
        DWORD written = 0;
        if (!WriteFile(file.handle, image.data(), total, &written, nullptr) || written != total)
            throw Failure{"ANDROID_TRANSFER_FAILED"};
        return "{\"bytes\":" + to_string(total) + "}";
    }
    if (cmd == L"get") {
        ComPtr<IPortableDeviceResources> resources;
        check(content->Transfer(&resources));
        check(resources->GetStream(a.at(3).c_str(), WPD_RESOURCE_DEFAULT, STGM_READ, &optimal, &stream));
        LocalFile(a.at(4), false).transfer(stream.Get(), false, request, optimal);
        return "null";
    }
    if (cmd == L"put") {
        LocalFile file(a.at(6), true);
        LARGE_INTEGER size{};
        if (!GetFileSizeEx(file.handle, &size)) check(HRESULT_FROM_WIN32(GetLastError()));
        auto v = objectProperties(a.at(4), a.at(5), false);
        check(v->SetUnsignedLargeIntegerValue(WPD_OBJECT_SIZE, size.QuadPart));
        check(content->CreateObjectWithPropertiesAndData(v.Get(), &stream, &optimal, nullptr), "ANDROID_FOLDER_UNWRITABLE");
        try {
            file.transfer(stream.Get(), true, request, optimal);
            check(stream->Commit(STGC_DEFAULT), "ANDROID_WRITE_UNCONFIRMED");
        } catch (...) {
            stream->Revert();
            throw;
        }
        ComPtr<IPortableDeviceDataStream> data;
        check(stream.As(&data), "ANDROID_WRITE_UNCONFIRMED");
        LPWSTR id = nullptr;
        check(data->GetObjectID(&id), "ANDROID_WRITE_UNCONFIRMED");
        TaskString holder(id, CoTaskMemFree);
        return json(id);
    }
    throw Failure{"ANDROID_TRANSFER_FAILED"};
}

string dispatch(const Args& a, int request) {
    if (a.at(1) == L"devices") return enumerate();
    for (auto it = devices.begin(); it != devices.end(); ++it) {
        if (it->second->handle != a.at(2)) continue;
        if (a[1] == L"close") { devices.erase(it); return "null"; }
        return it->second->execute(a, request);
    }
    if (a[1] == L"close") return "null";
    throw Failure{"ANDROID_DEVICE_DISCONNECTED"};
}

int main() {
    setvbuf(stdin, nullptr, _IONBF, 0);
    if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return 1;
    std::cout << "{\"ready\":true}" << std::endl;
    string line;
    while (std::getline(std::cin, line)) {
        int id = 0;
        try {
            Args fields;
            size_t pos = 0;
            for (;;) {
                auto end = line.find('\t', pos);
                fields.push_back(decode(line.substr(pos, end - pos)));
                if (end == string::npos) break;
                pos = end + 1;
            }
            id = std::stoi(fields.at(0));
            if (!id && fields.at(1) == L"cancel") continue;
            // A command that never returns leaves only its start in the log, which names the call
            // the driver blocked in. Starts are logged for writes and for anything soon after one.
            static ULONGLONG lastWrite = 0;
            const auto& name = fields.at(1);
            const bool write = name == L"delete" || name == L"put" || name == L"mkdir";
            const auto started = GetTickCount64();
            const bool traced = write || (lastWrite && started - lastWrite < 60000 && name != L"devices");
            if (traced) diag("begin " + to_string(id) + " " + narrow(name));
            if (write) lastWrite = started;
            auto result = dispatch(fields, id);
            const auto elapsed = GetTickCount64() - started;
            if (traced || (elapsed > 2000 && name != L"get" && name != L"put"))
                diag("end " + to_string(id) + " " + narrow(name) + " " + to_string(elapsed) + " ms");
            std::cout << "{\"id\":" << id << ",\"ok\":true,\"result\":" << result << "}" << std::endl;
        } catch (const Failure& error) {
            diag("fail " + to_string(id) + " " + error.code + " " + hex(error.hr));
            std::cout << "{\"id\":" << id << ",\"ok\":false,\"code\":\"" << error.code
                      << "\",\"message\":\"WPD " << unsigned(error.hr) << "\"}" << std::endl;
        } catch (...) {
            std::cout << "{\"id\":" << id << ",\"ok\":false,\"code\":\"ANDROID_TRANSFER_FAILED\"}" << std::endl;
        }
    }
    devices.clear();
    CoUninitialize();
}
