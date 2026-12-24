const path = require('path');

module.exports = {
  apps: [
    {
      name: 'zapcart-backend',
      script: 'dist/main.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: process.env.PM2_MAX_MEMORY || '700M',
      restart_delay: 3000,
      exp_backoff_restart_delay: 100,
      kill_timeout: 5000,
      listen_timeout: 10000,
      time: true,
      merge_logs: true,
      out_file: path.join(__dirname, 'logs/backend-out.log'),
      error_file: path.join(__dirname, 'logs/backend-error.log'),
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
