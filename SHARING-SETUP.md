# 云端相册部署

网页仍部署在 GitHub Pages。新功能需要你自己的 Supabase 免费项目；未配置云端前，不要替换线上网页。

## 1. 新建云端项目

在 https://supabase.com/dashboard 登录，在免费组织下创建 `christmas-tree` 项目。选择靠近访客的地区，保存数据库密码。不要升级付费。

核验项目的 Storage 配额至少为 1 GiB。当前应用自己的上限是总量 750 MiB、每日预留 100 MiB、每小时 100 份草稿。如果项目实际配额更低，先在迁移中的 `album_create` 函数降低对应上限。平台的流量、数据库和函数配额仍独立生效，免费方案不保证永远可用。

## 2. 部署数据库和函数

在本项目目录运行官方 Supabase CLI：

```powershell
npx --yes supabase@3.4.0 login
npx --yes supabase@3.4.0 db push --remote=YOUR_PROJECT_REF --yes
```

复制 `.env.example` 为 `.env.sharing`，把 `CLEANUP_SECRET` 换成 32 字节随机秘密，然后部署：

```powershell
npx --yes supabase@3.4.0 secrets set --remote=YOUR_PROJECT_REF --env-file .env.sharing --yes
npx --yes supabase@3.4.0 functions deploy albums --remote=YOUR_PROJECT_REF --use-api --yes
```

`supabase/config.toml` 仅对公开分享函数关闭网关 JWT 验证。相册表没有匿名读取或写入策略；上传权限和已发布不可变性由函数独立验证。不要为这些表或私有 Storage 桶添加公开访问策略。

## 3. 定时清理未完成草稿

在 Supabase Vault 中添加两个项目秘密：

- `album_cleanup_url`：`https://YOUR_PROJECT_REF.supabase.co/functions/v1/albums/cleanup`
- `album_cleanup_secret`：与函数 `CLEANUP_SECRET` 相同。

通过 SQL 编辑器运行 `supabase/cleanup-cron.sql`。它每 5 分钟清理过期草稿，每次最多 20 份；已发布相册不自动删除。删除失败会保留记录和空间预留，下一次重试，避免错误释放额度。

手动触发一次 `/cleanup`，请求头使用 `X-Cleanup-Secret`，确认返回 `removed` 数字；再确认 Cron 的运行记录成功。密钥不得放进分享链接、前端文件、公开 SQL 或 GitHub。

## 4. 接入网页并发布

将 `share-config.js` 的 `ALBUM_API_URL` 设置为：

```js
export const ALBUM_API_URL = "https://YOUR_PROJECT_REF.supabase.co/functions/v1/albums";
```

这个地址不是密钥。`SUPABASE_SERVICE_ROLE_KEY` 由云端函数运行环境自动提供，绝不能写入网页。

如果 `db push` 在本机直连数据库超时，可运行 `scripts/deploy-sharing.cjs`，传入官方 Supabase CLI 可执行文件的完整路径和项目编号。该脚本通过官方管理接口执行事务迁移、登记迁移版本、配置函数与 Vault、部署函数并验证清理接口，不依赖本机直连云数据库。它只会生成临时部署秘密，完成或失败后都删除临时文件；不要把命令错误的原始输出公开。

先在本地验证前端连接真实云端：如需本地访问，暂时在 `ALLOWED_ORIGINS` 加上实际本地来源（用逗号分隔）。检查完整上传、独立浏览器读取、原链接不可变、错误处理、清理任务和原本机相册恢复后，移除临时本地来源，再上传更新的前端文件及 `vendor/lucide/` 到 GitHub。原站点地址不变，分享链接使用 `#album=<UUID>`。

## 接口

所有接口位于函数 URL 下，没有公开相册列表。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| POST | `/` | 提交 `{dedication,photos:[{caption,size,sha256}]}`，预留额度，返回 `{id,uploadToken}` |
| PUT | `/:id/photos/:ordinal` | 带 `X-Upload-Token` 上传 WebP；验证大小、散列和文件容器 |
| POST | `/:id/publish` | 带上传凭证，在全部图片上传完成后固定相册 |
| GET | `/:id` | 只返回已发布相册题字、按顺序排列的标题及有效期一小时的照片地址 |
| POST | `/cleanup` | 仅供定时任务使用，要求 `X-Cleanup-Secret` |

分享链接本身不因照片地址到期而失效，重新打开时会获取新的照片地址。持有分享链接的人都能查看，不应用来分享需要保密的照片。

额度在创建草稿时一次性预留，以防并发上传超过上限；失败草稿也占用当天预算，24 小时后清理只释放总空间，不退还当天上传预算。相册计数、预留和发布均在数据库事务中完成。

## 回滚

回退前端文件即可恢复原有本机相册功能，不删除 IndexedDB 数据。不要删除云端表、存储桶或已发布相册，否则已有分享链接会失效。云服务尚未部署时，保持线上旧版本。
