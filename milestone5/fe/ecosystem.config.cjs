
module.exports = {
  apps: [
    {
      name: 'freespirit-fe',
      script: './server.js',
      cwd: __dirname,
      instances: 2,
      exec_mode: 'cluster',
      watch: false,
      max_memory_restart: '300M',
      kill_timeout: 5000,
      listen_timeout: 8000,
      node_args: '--disable-proto=delete',
      merge_logs: true,
      out_file: '/tmp/freespirit-fe-out.log',
      error_file: '/tmp/freespirit-fe-err.log',
      env: {
        NODE_ENV: 'production',
        PORT: 7812
      }
    }
  ]
};


