/**
 * PM2 ecosystem file for Bot-Binance production deployment.
 * Usage on the VPS:
 *   pm2 start ecosystem.config.js
 *   pm2 save
 *   pm2 startup    # and follow the printed command
 */
module.exports = {
  apps: [
    {
      name: 'bot-binance',
      script: 'dist/main.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      kill_timeout: 10000,           // allow graceful shutdown for OnApplicationShutdown
      wait_ready: false,
      restart_delay: 5000,           // wait 5s before restart loops
      max_restarts: 10,              // give up after 10 fails in 1 min
      min_uptime: '60s',             // process must run 60s to count as "up"
      env: {
        NODE_ENV: 'production',
        TZ: 'UTC',
      },
      out_file: 'logs/out.log',
      error_file: 'logs/err.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      time: true,
    },
  ],
};
