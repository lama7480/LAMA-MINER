async function shutdown() {
  if (closing) return;
  closing = true;

  clearInterval(timer);

  const forceExit = setTimeout(() => {
    console.error('Graceful shutdown timed out');
    process.exit(1);
  }, 10000);

  forceExit.unref();

  server.close(async (err) => {
    try {
      await pool.end();

      if (err) {
        console.error('Server shutdown error:', err);
        process.exitCode = 1;
      }
    } catch (error) {
      console.error('Database shutdown error:', error);
      process.exitCode = 1;
    } finally {
      clearTimeout(forceExit);
      process.exit();
    }
  });
}
