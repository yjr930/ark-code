// Windows entry point for the installed Ark Code IDE. The sibling Node script owns all CLI behavior.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <filesystem>
#include <string>

#pragma comment(lib, "user32.lib")

namespace {
using std::filesystem::path;
using std::wstring;

wstring environment(const wchar_t* name) {
    const DWORD size = GetEnvironmentVariableW(name, nullptr, 0);
    wstring value(size, L'\0');
    if (size) {
        value.resize(GetEnvironmentVariableW(name, value.data(), size));
    }
    return value;
}

bool isFile(const path& file) {
    const DWORD attributes = GetFileAttributesW(file.c_str());
    return attributes != INVALID_FILE_ATTRIBUTES && !(attributes & FILE_ATTRIBUTE_DIRECTORY);
}

path findNode() {
    const path configured(environment(L"ARKCODE_NODE"));
    if (!configured.empty()) {
        return configured.is_absolute() && isFile(configured) ? configured : path{};
    }

    // SearchPathW and an unqualified CreateProcessW can search the caller's working directory.
    const wstring entries = environment(L"PATH");
    for (size_t start = 0; start < entries.size();) {
        const size_t end = entries.find(L';', start);
        wstring entry = entries.substr(start, end - start);
        if (entry.size() >= 2 && entry.front() == L'"' && entry.back() == L'"') {
            entry = entry.substr(1, entry.size() - 2);
        }
        const path directory(entry);
        if (directory.is_absolute()) {
            const path candidate = directory / L"node.exe";
            if (isFile(candidate)) {
                return candidate;
            }
        }
        if (end == wstring::npos) {
            break;
        }
        start = end + 1;
    }
    return {};
}

bool validStream(HANDLE handle) {
    return handle && handle != INVALID_HANDLE_VALUE && GetFileType(handle) != FILE_TYPE_UNKNOWN;
}

HANDLE childStream(HANDLE handle, DWORD role) {
    // AttachConsole may populate missing streams. Keep existing redirects, including pipes.
    if (!validStream(handle)) {
        handle = GetStdHandle(role);
    }
    if (!validStream(handle)) {
        SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        return CreateFileW(L"NUL", role == STD_INPUT_HANDLE ? GENERIC_READ : GENERIC_WRITE,
                           FILE_SHARE_READ | FILE_SHARE_WRITE, &security, OPEN_EXISTING, 0, nullptr);
    }
    HANDLE copy = nullptr;
    if (!DuplicateHandle(GetCurrentProcess(), handle, GetCurrentProcess(), &copy,
                         0, TRUE, DUPLICATE_SAME_ACCESS)) {
        return INVALID_HANDLE_VALUE;
    }
    return copy;
}

int fail(bool desktop, wstring message, DWORD error = 0) {
    if (error) {
        message += L" (Windows error " + std::to_wstring(error) + L")";
    }
    if (desktop) {
        MessageBoxW(nullptr, message.c_str(), L"Ark Code", MB_OK | MB_ICONERROR);
    } else {
        message = L"arkcode-ide: " + message + L"\r\n";
        const HANDLE stream = GetStdHandle(STD_ERROR_HANDLE);
        DWORD written = 0;
        if (!WriteConsoleW(stream, message.data(), static_cast<DWORD>(message.size()), &written, nullptr)) {
            const int length = static_cast<int>(message.size());
            const int bytes = WideCharToMultiByte(CP_UTF8, 0, message.data(), length, nullptr, 0, nullptr, nullptr);
            std::string utf8(bytes, '\0');
            WideCharToMultiByte(CP_UTF8, 0, message.data(), length, utf8.data(), bytes, nullptr, nullptr);
            WriteFile(stream, utf8.data(), static_cast<DWORD>(bytes), &written, nullptr);
        }
    }
    return 1;
}

// Drain while Node runs. A detached IDE may outlive Node and still hold a copy of the writer.
wstring readDesktopError(HANDLE pipe, HANDLE process) {
    std::string text;
    char buffer[4096];
    DWORD available = 0;
    bool exited = false;
    while (PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr)) {
        if (available) {
            DWORD bytes = 0;
            if (!ReadFile(pipe, buffer, sizeof(buffer), &bytes, nullptr) || !bytes) {
                break;
            }
            if (text.size() < sizeof(buffer)) {
                text.append(buffer, bytes);
            }
        } else if (exited) {
            break;
        } else {
            exited = WaitForSingleObject(process, 20) != WAIT_TIMEOUT;
        }
    }
    CloseHandle(pipe);
    wstring message(text.size(), L'\0');
    const int length = static_cast<int>(text.size());
    message.resize(MultiByteToWideChar(CP_UTF8, 0, text.data(), length, message.data(), length));
    return message;
}
} // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR tail, int show) {
    const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    const HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
    const HANDLE errors = GetStdHandle(STD_ERROR_HANDLE);
    STARTUPINFOW caller{};
    GetStartupInfoW(&caller);
    const bool console = GetConsoleCP() != 0 || AttachConsole(ATTACH_PARENT_PROCESS);
    const bool desktop = !console && show != SW_HIDE && !(caller.dwFlags & STARTF_USESTDHANDLES)
        && !validStream(input) && !validStream(output) && !validStream(errors)
        && (!*tail || wcscmp(tail, L"launch") == 0);

    wstring executable(32768, L'\0');
    const DWORD length = GetModuleFileNameW(nullptr, executable.data(), static_cast<DWORD>(executable.size()));
    if (!length || length >= executable.size()) {
        return fail(desktop, L"Cannot locate the Ark Code launcher.", GetLastError());
    }
    executable.resize(length);
    const path bin = path(executable).parent_path();
    const path script = bin / L"arkcode-ide.mjs";
    if (!isFile(script)) {
        return fail(desktop, L"Missing IDE launcher script: " + script.native());
    }
    if (environment(L"ARKCODE_INSTALL_PREFIX").empty()
        && !SetEnvironmentVariableW(L"ARKCODE_INSTALL_PREFIX", bin.parent_path().c_str())) {
        return fail(desktop, L"Cannot set ARKCODE_INSTALL_PREFIX.", GetLastError());
    }
    const path node = findNode();
    if (node.empty()) {
        return fail(desktop, L"Cannot find node.exe. Add Node.js to PATH or set ARKCODE_NODE to its absolute path.");
    }
    wstring command = L"\"" + node.native() + L"\" \"" + script.native() + L"\"";
    if (*tail) {
        command += L" ";
        command += tail;
    }

    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = childStream(input, STD_INPUT_HANDLE);
    startup.hStdOutput = childStream(output, STD_OUTPUT_HANDLE);
    HANDLE reader = nullptr;
    if (desktop) {
        SECURITY_ATTRIBUTES security{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        if (!CreatePipe(&reader, &startup.hStdError, &security, 0)
            || !SetHandleInformation(reader, HANDLE_FLAG_INHERIT, 0)) {
            return fail(desktop, L"Cannot capture IDE startup errors.", GetLastError());
        }
    } else {
        startup.hStdError = childStream(errors, STD_ERROR_HANDLE);
    }
    if (startup.hStdInput == INVALID_HANDLE_VALUE || startup.hStdOutput == INVALID_HANDLE_VALUE
        || startup.hStdError == INVALID_HANDLE_VALUE) {
        return fail(desktop, L"Cannot prepare standard streams for Node.js.");
    }

    PROCESS_INFORMATION child{};
    const BOOL started = CreateProcessW(node.c_str(), command.data(), nullptr, nullptr, TRUE,
                                        console ? 0 : CREATE_NO_WINDOW, nullptr, nullptr, &startup, &child);
    const DWORD error = GetLastError();
    CloseHandle(startup.hStdInput);
    CloseHandle(startup.hStdOutput);
    CloseHandle(startup.hStdError);
    if (!started) {
        return fail(desktop, L"Cannot start " + node.native(), error);
    }
    CloseHandle(child.hThread);
    const wstring detail = desktop ? readDesktopError(reader, child.hProcess) : L"";
    DWORD code = 1;
    if (WaitForSingleObject(child.hProcess, INFINITE) != WAIT_OBJECT_0 || !GetExitCodeProcess(child.hProcess, &code)) {
        return fail(desktop, L"Cannot retrieve the Node.js exit code.", GetLastError());
    }
    CloseHandle(child.hProcess);
    if (desktop && code) {
        fail(true, detail.empty() ? L"IDE startup failed (exit code " + std::to_wstring(code) + L")." : detail);
    }
    return static_cast<int>(code);
}
