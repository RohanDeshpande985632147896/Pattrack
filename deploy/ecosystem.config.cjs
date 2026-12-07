module.exports = {
  apps: [
    {
      name: 'pattrack-api',
      script: 'server.js',
      cwd: '/opt/pattrack/backend',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PORT: 5000,
        HOST: '0.0.0.0'
      }
    }
  ]
};
