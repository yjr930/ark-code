@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "packaging=%~dp0..\packaging"
set "vswhere=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%vswhere%" (
    echo Cannot find vswhere.exe. Install Visual Studio Build Tools with MSVC and the Windows SDK. 1>&2
    exit /b 1
)

set "tools=Microsoft.VisualStudio.Component.VC.Tools.x86.x64"
if "%ARKCODE_LAUNCHER_ARCH%"=="arm64" set "tools=Microsoft.VisualStudio.Component.VC.Tools.ARM64"
set "vsdir="
for /f "usebackq delims=" %%i in (`"%vswhere%" -latest -products * -requires %tools% -property installationPath`) do set "vsdir=%%i"
if not defined vsdir (
    echo Cannot find Visual Studio with %tools%. 1>&2
    exit /b 1
)
call "%vsdir%\VC\Auxiliary\Build\vcvarsall.bat" %ARKCODE_LAUNCHER_ARCH%
if not "%errorlevel%"=="0" exit /b %errorlevel%

pushd "%ARKCODE_LAUNCHER_WORK%" || exit /b 1
rc.exe /nologo /I "%packaging%\icons" /fo arkcode-ide.res "%packaging%\windows\arkcode-ide.rc"
if not "%errorlevel%"=="0" exit /b %errorlevel%
cl.exe /nologo /MT /W4 /WX /std:c++17 /O2 /EHsc /utf-8 /DUNICODE /D_UNICODE /Foarkcode-ide.obj /Fearkcode-ide.exe "%packaging%\windows\arkcode-ide.cpp" arkcode-ide.res /link /SUBSYSTEM:WINDOWS user32.lib shell32.lib
exit /b %errorlevel%
