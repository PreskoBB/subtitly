@echo off
rem Builds subtitly-media-session.exe (x64, static CRT, no runtime to install). Needs Visual Studio Build Tools (C++)
rem and a Windows 10 SDK with C++/WinRT headers. Output: native\media-session\bin\subtitly-media-session.exe
setlocal
set HERE=%~dp0
set VCVARS=
rem VCVARS64 (set by packages/app/scripts/build-media-session.mjs from vswhere) names the C++ tools to use;
rem otherwise the usual folders are tried, the newest last so it wins (Visual Studio 2026 lives in a folder named 18)
if defined VCVARS64 if exist "%VCVARS64%" set "VCVARS=%VCVARS64%"
if "%VCVARS%"=="" for %%V in (2019 2022 18) do for %%E in (BuildTools Community Professional Enterprise) do (
  if exist "%ProgramFiles(x86)%\Microsoft Visual Studio\%%V\%%E\VC\Auxiliary\Build\vcvars64.bat" set "VCVARS=%ProgramFiles(x86)%\Microsoft Visual Studio\%%V\%%E\VC\Auxiliary\Build\vcvars64.bat"
  if exist "%ProgramFiles%\Microsoft Visual Studio\%%V\%%E\VC\Auxiliary\Build\vcvars64.bat" set "VCVARS=%ProgramFiles%\Microsoft Visual Studio\%%V\%%E\VC\Auxiliary\Build\vcvars64.bat"
)
if "%VCVARS%"=="" (echo No Visual Studio C++ tools found & exit /b 1)
echo C++ tools: %VCVARS%
call "%VCVARS%" >nul || exit /b 1
if not exist "%HERE%bin" mkdir "%HERE%bin"
if not exist "%HERE%obj" mkdir "%HERE%obj"
cl /nologo /std:c++17 /D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS /EHsc /O2 /MT /W3 /DUNICODE /D_UNICODE /utf-8 /Fo"%HERE%obj\\" "%HERE%media-session.cpp" /Fe"%HERE%bin\subtitly-media-session.exe" /link /SUBSYSTEM:CONSOLE || exit /b 1
echo built %HERE%bin\subtitly-media-session.exe
