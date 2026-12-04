# Docker 部署

Compose 会启动三个服务：

- `gateway`：非 root、只读文件系统的模型网关应用。
- `postgres`：PostgreSQL 16，保存客户、模型、渠道密钥、请求、任务、永久账本和余额持久化快照。
- `redis`：Redis 7，保存实时余额与冻结额度、跨实例限流、并发租约、缓存、Token 预算、异步任务热索引和待落库用量增量。

Redis 不承载文本、图片或视频请求队列。所有生成请求仍由服务直接调用上游，图片和视频状态只在客户发起查询时访问上游。

## 首次部署

首次部署时，将 `.env.compose.example` 复制为 `.env` 并填写凭据。PostgreSQL 与 Redis 密码会进入连接 URL，请使用随机十六进制值。若有正式域名，在 `.env` 中设置 `PUBLIC_BASE_URL`。沿用已有部署时，填入原有凭据及 pepper，保持数据库、Redis 和网关配置一致。

检查并启动：

```bash
chmod 600 .env
docker compose config --quiet
docker compose build --pull
docker compose up -d
docker compose ps
```

`gateway` 会等待 PostgreSQL 和 Redis 健康检查通过，随后自动运行 `drizzle/` 中尚未执行的迁移。默认管理页面地址为 `http://localhost:4300/admin/`。

```bash
docker compose logs -f gateway postgres redis
curl http://127.0.0.1:4300/health
```

## 数据持久化

默认持久化目录与 `docker-compose.yml` 同级：

```text
./postgres-data
./redis-data
```

`postgres-data` 保存最终业务与永久财务账本；`redis-data` 开启 AOF `everysec` 和 `noeviction`，保存实时余额、预算计数器和尚未 flush 的用量增量。停止、删除或重建容器不会删除这些目录。需要清空数据时必须先停止服务并手动删除对应目录，操作前应完成备份。

## 备份与恢复

创建 PostgreSQL 自定义格式备份：

```bash
docker compose exec -T postgres \
  sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
  > gateway-$(date +%Y%m%d-%H%M%S).dump
```

恢复前停止网关，避免恢复过程中继续写入：

```bash
docker compose stop gateway
docker compose exec -T postgres dropdb -U gateway --if-exists gateway
docker compose exec -T postgres createdb -U gateway gateway
docker compose exec -T postgres pg_restore -U gateway -d gateway --clean --if-exists < gateway.dump
docker compose start gateway
```

生产环境建议同时使用云盘快照或托管 PostgreSQL 的自动备份，并定期演练恢复。PostgreSQL 永久账本是灾难恢复依据，Redis 是运行时实时余额依据；两者都必须持久化和备份，不能只恢复其中一个后直接开放付费流量。

## 从旧 JSON 版本迁移

在切换流量前，先停止旧服务并备份 `data/gateway-store.json`。在项目目录配置目标 PostgreSQL 的 `DATABASE_URL`，并确保 `TOKEN_PEPPER` 与旧服务完全一致：

```bash
npm ci
npm run db:import-json -- --file data/gateway-store.json --dry-run
npm run db:import-json -- --file data/gateway-store.json
```

导入器不会修改源 JSON，不会打印渠道密钥，并会拒绝写入非空数据库。确实需要替换目标数据库时，先完成 `pg_dump`，再使用 `--force`。

## 升级

涉及账本迁移时使用短维护窗口，先构建新镜像，再停止付费流量并等待现有任务结算，最后备份 PostgreSQL 和 `redis-data`。停止网关会先尝试把 dirty 记录全部对账：

```bash
docker compose build --pull
docker compose stop gateway
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > gateway-before-billing-migration.dump
docker compose run --rm -e BILLING_ENGINE=postgres gateway node dist/src/db/migrate.js
```

迁移完成后启动网关。`BILLING_ENGINE=redis` 会从 PostgreSQL 快照初始化 Redis、重放 `pending` 流水，并在健康状态正常后接受付费请求：

```bash
docker compose up -d
docker compose ps
docker compose logs --tail=200 gateway
curl http://127.0.0.1:4300/health
```

确认 health 中 `billing: "ok"`、待处理流水为零后再恢复流量。若要回滚，必须再次进入维护模式，正常停止网关完成最后一次对账，再把 Compose 的 `BILLING_ENGINE` 改为 `postgres`；运行期间禁止自动双轨切换。

应用启动时会自动执行向前迁移。多实例部署时，建议在发布流程中单独运行一次 `npm run db:migrate`，并将应用实例的 `AUTO_MIGRATE` 设置为 `false`。

## HTTPS 与反向代理

应用容器内部监听 HTTP `4300`。公网部署应由 Nginx、Caddy、Traefik 或云负载均衡器终止 HTTPS，并把 Compose 中的 `PUBLIC_BASE_URL` 改为实际 HTTPS 域名。

如果反向代理和 Compose 位于同一台机器，可将端口映射限制到本机：

```yaml
ports:
  - "127.0.0.1:4300:4300"
```

PostgreSQL 默认映射到宿主机 `0.0.0.0:5432`，供外部迁移工具连接。必须在云安全组或主机防火墙中仅允许迁移机器的固定 IP 访问该端口；迁移完成后可把 Compose 端口映射中的 `0.0.0.0` 改为 `127.0.0.1`，或关闭对应防火墙规则。

在外部机器的项目目录执行迁移：

```bash
DATABASE_URL='postgresql://gateway:数据库密码@服务器IP:5432/gateway' npm run db:migrate
```

Redis 不映射宿主机端口，并继续通过独立密码、内部网络、AOF 和 `noeviction` 运行。

## 并发部署

多个 `gateway` 实例可以共用同一 PostgreSQL 与 Redis。实时余额、RPM、并发、Token 预算和用量增量均为跨实例协调；财务对账器使用 Redis 主节点锁确保同一时间只有一个主 Worker。

高并发上线前应根据实例数调整 `DATABASE_MAX_CONNECTIONS`，同时确认宿主机文件描述符、反向代理连接数和上游渠道限额。Redis 不会替上游排队；超过平台或上游限制的请求会直接返回错误。

## 常用命令

```bash
docker compose restart gateway
docker compose logs --tail=200 gateway
docker compose exec postgres psql -U gateway -d gateway
docker compose exec redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning info persistence'
docker compose down
```
