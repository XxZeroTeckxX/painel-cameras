@echo off
rem Remove o inicio automatico e as regras de firewall (os arquivos da pasta ficam)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Gerenciar.ps1" -Acao desinstalar
