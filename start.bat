@echo off
REM Starts the SQL Analytics Agent locally: backend (3001) + frontend (5173).
REM Requires Node.js 22.13+, HF_TOKEN (with inference credits) and the mail settings in .env.
cd /d "%~dp0"

if not exist backend\node_modules (
  echo Installing backend dependencies...
  pushd backend && call npm install && popd
)
if not exist frontend\node_modules (
  echo Installing frontend dependencies...
  pushd frontend && call npm install && popd
)

start "SQL Agent Backend" cmd /k "cd /d %~dp0backend && npm start"
start "SQL Agent Frontend" cmd /k "cd /d %~dp0frontend && npm run dev"

timeout /t 5 /nobreak >nul
start "" http://localhost:5173
