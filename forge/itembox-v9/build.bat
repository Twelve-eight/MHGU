@echo off
rem Builds both MHGU Item Box Expansion V9 Forge PC 0.7 plugins (MSVC x64, C only):
rem   1) 170w Core: dist\mods\0100770008DD8000\ItemBoxV9\plugins\itembox_v9.dll
rem   2) 210w Full: dist\mods\0100770008DD8000\ItemBoxV9-Full210w\plugins\itembox_v9_210w.dll
setlocal
cd /d "%~dp0"

rem Keep all temporary build files off C: (honor custom non-C: TEMP/TMP if provided)
if not exist "G:\tmp\mhgu-v9-forge" mkdir "G:\tmp\mhgu-v9-forge"
if not defined TEMP set "TEMP=G:\tmp"
echo %TEMP%| findstr /i /b "C:" >nul && set "TEMP=G:\tmp"
if not defined TMP set "TMP=%TEMP%"
echo %TMP%| findstr /i /b "C:" >nul && set "TMP=%TEMP%"

rem Locate Visual Studio 2022 BuildTools environment
where cl >nul 2>&1 && goto :env_ok
if exist "G:\VS\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" (
    call "G:\VS\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul || exit /b 1
    goto :env_ok
)
"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -property installationPath > "G:\tmp\mhgu-v9-forge\vsdir.txt"
set /p VSDIR=<"G:\tmp\mhgu-v9-forge\vsdir.txt"
call "%VSDIR%\VC\Auxiliary\Build\vcvars64.bat" >nul || exit /b 1
:env_ok

if not defined FORGE_PC_INC set "FORGE_PC_INC=..\..\..\forge-pc-zh\include"
set "INC=%FORGE_PC_INC%"
set "OUT170=dist\mods\0100770008DD8000\ItemBoxV9\plugins"
set "OUT210=dist\mods\0100770008DD8000\ItemBoxV9-Full210w\plugins"

if not exist build mkdir build
if not exist "%OUT170%" mkdir "%OUT170%"
if not exist "%OUT210%" mkdir "%OUT210%"

echo === Building ItemBox V9 Core 170w ===
cl /nologo /utf-8 /O2 /MT /W4 /WX /LD /DV9_VARIANT_170W itembox_v9.c /I"%INC%" /Fo:build\itembox_v9_170w.obj /Fe:"%OUT170%\itembox_v9.dll" /link /IMPLIB:build\itembox_v9_170w.lib || exit /b 1
del /q "%OUT170%\itembox_v9.exp" 2>nul

echo === Building ItemBox V9 Full 210w ===
cl /nologo /utf-8 /O2 /MT /W4 /WX /LD /DV9_VARIANT_210W itembox_v9.c /I"%INC%" /Fo:build\itembox_v9_210w.obj /Fe:"%OUT210%\itembox_v9_210w.dll" /link /IMPLIB:build\itembox_v9_210w.lib || exit /b 1
del /q "%OUT210%\itembox_v9_210w.exp" 2>nul

echo.
echo Built:
echo   %OUT170%\itembox_v9.dll
echo   %OUT210%\itembox_v9_210w.dll
