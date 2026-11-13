import { createApplication, configFromEnvironment } from './app.mjs';

const app = await createApplication(configFromEnvironment(process.env));
app.server.listen(app.config.port, app.config.host, () => {
  console.log(`见效已启动 ${app.config.publicURL}`);
  console.log('管理员可在账号设置中管理模型供应商、密钥与当前模型。');
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => { await app.close(); process.exit(0); });
}
