const server = Bun.spawn(["bun", "--watch", "src/server/index.ts"], {
  stdout: "inherit",
  stderr: "inherit",
});

const web = Bun.spawn(["bunx", "--bun", "vite"], {
  stdout: "inherit",
  stderr: "inherit",
});

process.on("SIGINT", () => {
  server.kill();
  web.kill();
  process.exit(0);
});

await Promise.race([server.exited, web.exited]);

export {};
