@echo off
rem Abre o painel de cameras no navegador
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Gerenciar.ps1" -Acao abrir
