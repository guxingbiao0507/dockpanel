# 从宝塔面板迁移：`bt-export.py` 导出工具与迁移包格式

`scripts/plus/bt-export.py` 是一个在**宝塔 (BT Panel / aaPanel) 主机上**运行的只读脚本，用来：

- 盘点这台主机上有哪些网站、数据库、FTP、计划任务、插件，以及哪些配置迁移时需要人工处理；
- 把选定的站点导出成一个**迁移包目录**，由本面板的导入功能读取。

本文档同时是迁移包格式 (`schema_version: 1`) 的规范，导入端以此为准。
文中所有域名、库名、路径均为虚构示例。

## 1. 运行要求

- Python 3.6 及以上，只用标准库，单文件，无需安装依赖（CentOS 7 自带的 Python 3.6 可用，也可以用宝塔自带的 `btpython`）。
- 以 root 运行（需要读取 `/www/server/panel/data` 和站点目录）。
- 兼容两种宝塔数据布局：
  - 新版（约 9.x 起）：`/www/server/panel/data/db/*.db` 分库（`site.db`、`database.db`、`crontab.db`、`ftp.db`、`panel.db`、`firewall.db`、`docker.db` 等）；
  - 旧版（7.x / 8.x）：单库 `/www/server/panel/data/default.db`。

  脚本按表名查找：先看分库，再看 `data/db/default.db`，最后看 `data/default.db`，用第一个存在该表的库。

## 2. 它读什么、绝不做什么

**读取：**

| 来源 | 用途 |
|------|------|
| 宝塔 SQLite 库中的 `sites` `domain` `binding` `databases` `database_servers` `ftps` `crontab` `config` `firewall` / `firewall_new` `docker_sites` 表 | 各类清单 |
| `panel/vhost/{nginx,apache,openlitespeed}/` 下的站点 vhost、`rewrite/`、`proxy/`、`redirect/`、`cert/` | 站点配置 |
| `panel/data/proxyfile.json`、`redirect.conf`、`site_dir_auth.json` | 反代、重定向、目录保护 |
| `panel/plugin/*/info.json`、`panel/class/common.py`（仅取版本号） | 插件与面板版本 |
| 站点目录下的 `.user.ini`、`.htaccess`；加 `--with-files` 时读取整个站点目录 | 站点文件 |
| 本地 MySQL（仅 `information_schema` 查询；加 `--with-db` 时 `mysqldump`） | 数据库大小与导出 |
| `docker ps`（只读）、`/etc/os-release` 等 | 主机概况 |

**绝不做：**

- 不写 `/www` 下任何文件，不修改宝塔数据库、vhost、计划任务。
- 不启动、停止、重启任何服务或容器，不调用宝塔自己的命令行。
- SQLite 一律以只读 URI (`mode=ro`) 打开；被锁时退到 `immutable=1`；遇到 WAL 模式且有未合并日志的库，会把库文件复制到权限 0700 的私有临时目录再读，结束时删除，避免在宝塔目录里生成 `-shm` 文件。
- 不联网，不向任何外部地址发送数据。
- 拒绝把输出写进 `/www`、面板目录或任何站点目录（Web 可访问的位置）。
- 导出目录必须为空或不存在，不覆盖已有文件。

**关于密码解密：** 新版宝塔把 `password`、`mysql_root` 等字段加密后以 `BT-0x:` 开头存储。只有在确实需要明文时（`--with-secrets`，或需要用数据库账号连接本地 MySQL），脚本才会调用宝塔自带 Python 里的解密函数 (`PluginLoader.db_decrypt`)。这个调用不写任何文件；如果解密依赖的 `data/div.pl` 不存在，脚本直接放弃解密而不是让宝塔去创建它。解不开的密码在清单里为 `null`，并带有 `password_state: "encrypted_unreadable"`。

## 3. 用法

```bash
# 中文摘要：数量、每个站点的域名 / PHP 版本 / 证书到期 / 伪静态 / 反代 / 迁移提示
python3 bt-export.py --summary

# JSON 盘点报告（默认模式，不含密码），输出到标准输出或文件
python3 bt-export.py --inspect
python3 bt-export.py --inspect -o /root/bt-inspect.json

# 导出一个站点的配置（不含文件和数据库）
python3 bt-export.py --export -o /root/bt-bundle --sites example.com

# 导出两个站点，带站点文件和关联数据库，额外排除上传目录
python3 bt-export.py --export -o /root/bt-bundle --sites example.com,blog.example.com \
    --with-files --with-db --exclude 'uploads/tmp' --exclude '*.zip'

# 站点和数据库在宝塔里没有关联时，手工指定库名
python3 bt-export.py --export -o /root/bt-bundle --sites example.com --with-db --databases example_db

# 整机导出，包含密码和证书私钥
python3 bt-export.py --export -o /root/bt-bundle --all --with-files --with-db --with-secrets
```

| 参数 | 说明 |
|------|------|
| `--inspect` | 输出 JSON 盘点报告（默认）。`-o FILE` 写到文件（权限 0600）。 |
| `--summary` | 输出中文摘要。 |
| `--export -o DIR` | 写迁移包目录。`DIR` 必须为空或不存在。 |
| `--sites a,b` / `--all` | 选择站点，名称为宝塔里的站点名。都不写时等同 `--all`。 |
| `--with-files` | 打包站点目录为 `files.tar.gz`。 |
| `--with-db` | 用 `mysqldump` 导出本地 MySQL 库。默认导出所选站点关联的库（`databases.pid`）；`--all` 时导出全部。 |
| `--databases a,b` | 配合 `--with-db`，明确指定要导出的库。 |
| `--with-secrets` | 在清单中写入数据库 / FTP 密码，并导出证书私钥和目录保护密码文件。只能与 `--export` 一起用。 |
| `--exclude PATTERN` | 打包文件时的额外排除模式，可重复。 |
| `--sizes` | 用 `du` 统计站点目录大小（慢，默认不做）。 |
| `--panel-root DIR` | 面板目录，默认 `/www/server/panel`；也可用环境变量 `BT_PANEL_ROOT`。 |

**退出码：** `0` 表示清单已成功写出（单项失败会记入 `warnings`，不影响退出码）；`2` 表示致命错误（找不到宝塔数据、输出位置不允许、参数错误、指定的站点不存在等）。

**文件打包的排除规则：** 默认排除 `runtime/cache`、`*.log`、`node_modules/.cache`、`.user.ini`。模式按 shell 通配匹配文件名或相对路径；含 `/` 的模式匹配路径中任意位置的连续目录段。套接字、管道、设备文件一律跳过。符号链接按链接本身保存，不跟随。`.user.ini` 在宝塔上带不可修改属性且内容是旧主机的路径，所以不进压缩包，而是单独存为 `user.ini` 供参考。

## 4. 迁移包目录结构

```
bt-bundle/
├── manifest.json                 清单（格式见第 5 节）
├── SHA256SUMS                    包内所有文件的校验和，可用 sha256sum -c 验证
├── sites/
│   └── example.com/
│       ├── vhost.conf            宝塔生成的 nginx 或 apache 虚拟主机配置（原样）
│       ├── vhost.detail.conf     仅 OpenLiteSpeed
│       ├── rewrite.conf          nginx 伪静态规则（仅在有实际内容时）
│       ├── htaccess              Apache 主机上的 .htaccess（仅 Apache）
│       ├── proxy/*.conf          反向代理配置片段（原样）
│       ├── redirect/*.conf       重定向配置片段（原样）
│       ├── ssl/fullchain.pem     证书链
│       ├── ssl/privkey.pem       私钥（仅 --with-secrets）
│       ├── dir_auth/*.htpasswd   目录保护密码文件（仅 --with-secrets）
│       ├── user.ini              站点的 .user.ini 副本
│       └── files.tar.gz          站点目录（仅 --with-files，路径相对站点目录）
├── databases/
│   └── example_db.sql.gz         mysqldump 结果（仅 --with-db）
└── cron/
    └── 12.sh                     Shell 类计划任务的脚本正文，文件名为任务 id
```

- 目录名和文件名中除字母、数字、`.`、`_`、`-` 以外的字符会替换为 `_`。导入端**不要自己拼路径**，以清单里 `sites[].bundle` 和 `databases[].dump`、`crons[].script_file` 给出的相对路径为准。
- 包目录权限为 0700，文件为 0600。
- 数据库导出使用 `mysqldump --single-transaction --routines --triggers --hex-blob --default-character-set=utf8mb4`（MySQL 支持时加 `--set-gtid-purged=OFF`）。连接密码通过权限 0600 的临时 `--defaults-extra-file` 传入，不出现在命令行上，用完即删。
- 面板记录的 root 密码失效时，脚本改用该库自己的账号导出（附加 `--no-tablespaces`），并写一条警告：这种情况下存储过程和函数可能因权限不足而缺失。

## 5. `manifest.json` 格式

盘点报告（`--inspect`）与迁移包清单是同一个结构。键名为英文，面向人的文字（`warnings`、`notes`）为中文。

### 5.1 顶层

| 字段 | 类型 | 说明 |
|------|------|------|
| `schema_version` | int | 固定为 `1`。 |
| `tool_version` | string | 脚本版本。 |
| `generated_at` | string | UTC 时间，`YYYY-MM-DDTHH:MM:SSZ`。 |
| `mode` | string | `inspect` 或 `export`。 |
| `secrets_included` | bool | 是否使用了 `--with-secrets`。 |
| `host` | object | 见 5.2。 |
| `source_tables` | object | 每张表实际取自哪个库文件，如 `{"sites": "db/site.db"}`，用于排查。 |
| `export` | object / null | 仅导出模式：`selected_sites[]`、`all_sites`、`with_files`、`with_db`、`with_secrets`、`dumped_databases[]`、`excludes[]`。 |
| `sites` | array | 见 5.3。导出模式下只包含被选中的站点。 |
| `databases` | array | 见 5.4。始终列出全部数据库。 |
| `ftps` | array | 见 5.5。 |
| `crons` | array | 见 5.6。 |
| `plugins` | array | `name`、`title`、`version`。 |
| `firewall` | object | `rules`（数量）、`source`（取自哪张表）、`open_ports[]`（`port` 字符串，可为 `8000-8010` 这样的范围；`protocol`；`policy`；`source`；`remark`）。 |
| `docker` | object | `containers`、`running`（取不到时为 `null`）、`bt_docker_sites`（宝塔 Docker 网站数量）。 |
| `warnings` | string[] | 全局警告，中文。 |

### 5.2 `host`

| 字段 | 说明 |
|------|------|
| `os` / `kernel` / `arch` | 发行版名称、内核版本、架构。 |
| `panel_version` | 宝塔版本，如 `"8.0.5"`；识别不到为 `null`。 |
| `panel_root` | 面板目录。 |
| `db_layout` | `split`（分库）或 `single`（单库）。 |
| `webserver` | `nginx`、`apache` 或 `openlitespeed`。 |
| `webserver_version` | 如 `"1.24.0"`，取不到为 `null`。 |
| `php_versions[]` | `id`（如 `"74"`）、`version`（如 `"7.4.33"`）、`installed`。 |
| `mysql_version` | 如 `"5.7.44"`，未安装为 `null`。 |
| `python` | 运行脚本的 Python 版本。 |

### 5.3 `sites[]`

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | int | 宝塔站点 id。 |
| `name` | string | 宝塔站点名（通常是主域名）。 |
| `path` | string | 站点目录，如 `/www/wwwroot/example.com`。 |
| `run_path` | string | 运行目录，相对 `path`，如 `/public`；未设置为 `/`。 |
| `status` | string | `running` 或 `stopped`。 |
| `project_type` | string | 宝塔记录的项目类型：`PHP`、`html`、`proxy`、`Node`、`Java`、`Go`、`Python`、`Other`、`net` 等。旧版没有该列时为 `PHP`。 |
| `php_version` | string / null | `"74"`、`"82"` 这样的两到三位数字；`"00"` 表示纯静态；`"other"` 表示自定义；非 PHP 项目或找不到 vhost 时为 `null`。 |
| `remark` / `created_at` / `expires` | string / null | 备注、创建时间、到期日期（永久为 `null`）。 |
| `domains[]` | array | `name`、`port`（int）。 |
| `bindings[]` | array | 子目录绑定：`domain`、`path`（相对站点目录）、`port`。 |
| `ssl` | object | `enabled`（vhost 中是否启用）、`force_https`、`cert_present`、`issuer`、`subject`、`san[]`、`not_after`（UTC）、`days_left`（已过期为负数）。 |
| `rewrite` | object | `present`（规则文件存在且有非注释内容）、`bytes`、`sha256`、`defines_root_location`（规则中自带 `location /`、`location = /` 或 `location ^~ /`）。 |
| `proxies[]` | array | 见下表。 |
| `redirects[]` | array | `name`、`kind`（`domain` / `path`）、`domains[]`、`path`、`target`、`code`（301 / 302）、`keep_path`、`enabled`。 |
| `dir_auth[]` | array | 目录保护：`name`、`path`。只有路径，不含账号密码。 |
| `hotlink` | object | 防盗链：`enabled`、`extensions[]`、`domains[]`、`allow_empty_referer`。 |
| `default_documents` | string[] | 默认文档顺序。 |
| `open_basedir` | string / null | `.user.ini` 中的 `open_basedir` 值。 |
| `size_bytes` | int / null | 站点目录大小，仅 `--sizes`。 |
| `logs` | object | `access`、`error` 日志路径。 |
| `project_config` | object / null | 宝塔为非 PHP 项目保存的配置（端口、启动命令等）。未加 `--with-secrets` 时，键名像密码 / 令牌的值会被置为 `null`。 |
| `compat` | object | 见第 6 节。 |
| `bundle` | object / null | 仅导出模式，见下。 |

`proxies[]` 每一项：

| 字段 | 说明 |
|------|------|
| `name` | 代理名称。来自 vhost 内联配置的条目名为 `vhost:<location>`。 |
| `path` | 代理目录，如 `/api`。来自配置文件解析的条目会带 nginx 修饰符，如 `^~ /api`。 |
| `target` | 目标 URL，如 `http://127.0.0.1:3000`。 |
| `host_header` | 发送的 Host，可能是 `$host`；未设置为 `null`。 |
| `websocket` | 配置中是否设置了 `Upgrade` 头。 |
| `cache` / `cache_time` | 是否启用代理缓存及时长。 |
| `sub_filters[]` | 内容替换：`from`、`to`。 |
| `advanced` | 宝塔的“高级功能”开关。 |
| `enabled` | 是否启用。 |
| `source` | `panel`（宝塔反代列表 `proxyfile.json`）、`file`（代理目录中未登记的配置文件）、`vhost`（vhost 里内联的 `proxy_pass`，常见于 Node / Java / Go / Python / 反代项目）。 |
| `file` | 对应的配置文件名（位于包内 `proxy/`），没有则为 `null`。 |

`bundle` 中的路径都相对迁移包根目录，不存在的为 `null` 或空数组：`dir`、`vhost`、`rewrite`、`htaccess`、`proxy[]`、`redirect[]`、`ssl_fullchain`、`ssl_privkey`、`user_ini`、`dir_auth[]`、`files_archive`、`files_stats`（`files`、`bytes`、`skipped_special`、`excluded`、`errors`）。

### 5.4 `databases[]`

| 字段 | 说明 |
|------|------|
| `id` / `site_id` | 数据库 id；关联的站点 id（宝塔的 `pid`，为 0 时输出 `null`）。 |
| `name` / `username` | 库名、用户名。 |
| `type` | `MySQL`、`PgSQL`、`MongoDB`、`SQLServer`、`Redis`。旧版没有该列时为 `MySQL`。 |
| `password` | 仅 `--with-secrets` 时有值，否则为 `null`。 |
| `password_state` | `withheld`（未要求输出）、`plain`、`decrypted`、`encrypted_unreadable`（宝塔加密且解不开）、`empty`。 |
| `access` | 宝塔的访问权限字段：`127.0.0.1`、`%` 或 IP 列表。 |
| `remote_server` | 库在远程数据库服务器上时为对象：`id`、`host`、`port`、`remark`、`source`（`server` 表示宝塔登记的远程服务器，`inline` 表示记录在库自身的连接配置里）；本地库为 `null`。从不包含远程服务器的管理密码。 |
| `remark` | 备注。 |
| `size_bytes` | 数据加索引大小，取自 `information_schema`；MySQL 不可达或无权限时为 `null`。 |
| `dump` | 导出文件的相对路径，未导出为 `null`。 |

### 5.5 `ftps[]`

`id`、`site_id`、`name`、`path`、`status`（`enabled` / `disabled`）、`password`（仅 `--with-secrets`）、`remark`。

### 5.6 `crons[]`

| 字段 | 说明 |
|------|------|
| `id` / `name` | 任务 id、名称。 |
| `type` | 宝塔的 `sType`：`toShell`、`site`、`database`、`logs`、`path`、`rememory`、`toUrl`、`webshell` 等。 |
| `schedule` | 宝塔原始字段：`type`、`where1`、`where_hour`、`where_minute`、`second`、`time_type`、`special_time`、`time_set`。 |
| `cron_expr` | 换算出的标准 5 段表达式；无法表示时为 `null`。 |
| `status` | `enabled` / `disabled`。 |
| `script` | Shell 任务的脚本正文。 |
| `target` | 宝塔的 `sName`（备份对象：站点名、库名、目录，或 `ALL`）。 |
| `backup_to` | 备份目的地（`localhost` 或云存储插件名）。 |
| `keep` | 保留份数。 |
| `url` | `toUrl` 任务访问的地址。 |
| `echo` | 宝塔为任务生成的脚本文件名（位于 `/www/server/cron/`）。 |
| `notes[]` | 该任务的迁移提示。 |
| `script_file` | 仅导出模式：脚本在包内的相对路径。 |

周期换算规则：

| 宝塔周期 | `cron_expr` |
|----------|-------------|
| `day`（每天 H:M） | `M H * * *` |
| `day-n`（每 N 天） | `M H */N * *` |
| `hour`（每小时第 M 分钟） | `M * * * *` |
| `hour-n`（每 N 小时） | `M */N * * *` |
| `minute-n`（每 N 分钟） | `*/N * * * *` |
| `week`（每周 W） | `M H * * W`，周日统一写成 `0` |
| `month`（每月 D 号） | `M H D * *` |
| `second-n`（每 N 秒） | `null`，标准 cron 无法表示 |

## 6. 兼容性提示及其含义

`sites[].compat` 的四个布尔值供导入端做判断，`notes[]` 是给人看的中文说明。

| 标志 / 提示 | 触发条件 | 迁移时意味着什么 |
|-------------|----------|------------------|
| `legacy_php` | PHP 版本低于 8.1 | 目标主机需要提供同版本的 PHP，或者先升级应用。 |
| PHP 版本为自定义 | `php_version` 不是数字 | 站点用了自定义的 PHP 处理方式，需人工确认。 |
| `needs_rewrite` | 有 nginx 伪静态规则，或 Apache 下有 `.htaccess` | 导入时必须带上规则，否则站点内页会 404。 |
| 伪静态自带 `location /` | `rewrite.defines_root_location` 为真 | 导入端不能再生成自己的 `location /`，否则 nginx 会报重复定义。 |
| `apache_htaccess` | 源主机是 Apache 且站点有 `.htaccess` | 规则是 Apache 语法，迁到 nginx 需人工改写。原文件在包内 `htaccess`。 |
| OpenLiteSpeed 站点 | 源主机是 OLS | 配置无法自动转换。 |
| `remote_proxy` | 有反代目标不是本机地址 | 迁移后要确认新主机能访问目标，对方若有 IP 白名单需要更新。 |
| 反代使用缓存 / 内容替换 / 高级配置 | 任一反代的 `cache`、`sub_filters`、`advanced` 为真 | 需要对照 `proxy/*.conf` 人工核对。 |
| 转发到本机端口 | vhost 内联 `proxy_pass` 指向本机 | 后端进程（Node / Java / Go / Python 等）不会随站点迁移，需要另行部署。 |
| 项目类型非 PHP / html / proxy | `project_type` 为其他值 | 运行环境和进程守护要在目标主机重建，`project_config` 可作参考。 |
| 目录密码保护 | `dir_auth` 非空 | 默认不导出密码文件，需重新设置；加 `--with-secrets` 会导出 htpasswd 文件。 |
| 防盗链 | `hotlink.enabled` | 需在目标面板重新配置。 |
| 重定向规则 | 有重定向 | 对照 `redirect/*.conf` 核对。 |
| 子目录绑定 | `bindings` 非空 | 目标面板要按独立站点或 `location` 处理。 |
| 运行目录不是 `/` | `run_path` 不为 `/` | 站点根目录要指向该子目录，文件仍按完整站点目录迁移。 |
| 非 80 / 443 端口 | 有域名绑定在其他端口 | 需要在目标主机放行端口并让站点监听它。 |
| 证书已过期 / 即将到期 | `days_left` 小于 0 或小于 30 | 迁移后需要重新签发。 |
| 启用了 SSL 但找不到证书 | vhost 有 SSL 配置而证书文件缺失 | 需要重新签发或上传证书。 |
| 站点停用 | `status` 为 `stopped` | 确认是否还需要迁移。 |
| 站点目录不存在 | `path` 不是目录 | 文件无法导出。 |
| 未找到 vhost | 没有对应的虚拟主机配置文件 | 只能按数据库记录迁移，PHP 版本等信息不可靠。 |
| vhost 根目录与面板记录不一致 | vhost 的根目录不在 `path` 之下 | 需人工确认真实的站点目录。 |
| 设置了到期时间 | `expires` 非空 | 宝塔到期后会自动停站，目标面板没有对应行为。 |

全局 `warnings` 中常见的几类：

- **面板记录的 MySQL root 密码不可用**：root 密码在面板之外被改过。数据库大小和导出会改用各库自己的账号，可能缺存储过程。
- **密码字段为宝塔加密格式且无法解密**：对应密码为 `null`，迁移后需要重设。
- **数据库位于远程数据库服务器 / 类型不是 MySQL**：不导出，需要单独迁移。
- **所选站点没有关联的数据库**：宝塔里站点和库没有关联关系，用 `--databases` 指定。
- **已安装宝塔 WAF / 防篡改 / 负载均衡插件**：这些插件的规则和配置不迁移。
- **宝塔中有 Docker 网站**：本工具不导出容器和编排文件。
- **表在当前库为空但旧库有数据**：升级后旧的 `default.db` 里可能留有残余数据，脚本以当前库为准。
- **打包时有条目读取失败**：个别文件无法读取，压缩包中缺少这些文件。

计划任务方面：`toShell` 和 `toUrl` 可以直接重建；`site`、`database`、`logs`、`path`、`rememory`、`webshell` 等类型依赖宝塔内置脚本，需要用目标面板的对应功能（备份、日志切割等）重新配置，`target`、`backup_to`、`keep` 字段提供了所需参数。

## 7. 隐私与安全

- 默认输出**不含**任何密码或私钥。但盘点报告仍然包含站点名、域名、路径、库名、用户名，以及 Shell 计划任务的脚本正文（脚本里如果写了密码，会原样出现）。请把它当作内部资料，不要贴到公开场合。
- `--with-secrets` 会把数据库密码、FTP 密码写进 `manifest.json`，并导出证书私钥和目录保护密码文件。运行时脚本会在标准错误输出提醒。使用时请注意：
  - 迁移包只放在仅 root 可读的位置（脚本已拒绝写入 `/www` 和站点目录）；
  - 传输时使用 `scp` / `rsync over ssh` 等加密通道；
  - 导入完成后删除迁移包，或至少删除 `manifest.json`、`ssl/privkey.pem` 和 `dir_auth/`；
  - 迁移完成后建议轮换数据库和 FTP 密码。
- 数据库导出文件和站点文件压缩包本身就包含业务数据，无论是否加 `--with-secrets` 都应同样对待。
- 脚本不会输出面板登录账号、面板密码、MySQL root 密码和远程数据库服务器的管理密码。

## 8. 已知限制

- 只导出 MySQL / MariaDB 本地库；PostgreSQL、MongoDB、SQL Server、Redis 以及远程库只列入清单。
- PHP 扩展列表、`php.ini` 与 PHP-FPM 调优参数、站点流量限制、日志内容、宝塔备份文件、邮局、WAF 规则不在导出范围内。
- 证书只导出文件，不导出自动续签所用的 ACME 账号和 DNS 接口凭据，迁移后需要重新申请。
- 宝塔的“多时间点执行”计划任务（`time_type` 为 `sweek` / `sday` / `smonth`）无法精确换算，`cron_expr` 仅为近似，`notes` 中会说明。
- 站点文件打包不保留 ACL 和扩展属性；打包期间仍在写入的文件可能不一致，建议在低峰期导出或迁移前做一次增量同步。
- 用 `--panel-root` 指向非默认目录时，MySQL 仍然是本机实际运行的那个实例。

## 9. 在本面板里导入

入口：侧边栏「Plus 增强 → 从宝塔导入」（仅管理员）。

1. 在宝塔主机上导出，并把整个目录传到目标节点的 `/var/backups/dockpanel/bt-import/` 下：

   ```bash
   python3 bt-export.py --export -o /root/bt-bundle --all --with-files --with-db --with-secrets
   scp -r /root/bt-bundle root@新服务器:/var/backups/dockpanel/bt-import/
   ```

   必须放在这个目录：面板的代理程序在沙箱里运行，读不到 `/root`、`/home` 和 `/tmp`；这个目录权限为 0700，也不在任何网站目录之下。

2. 在页面里填目录、点「读取迁移包」。页面会列出每个站点将被创建成什么，以及哪些内容不会迁移。
3. 勾选站点、数据库、计划任务，点「开始导入」。站点逐个导入，每一步的结果都会列出来；某一步失败不影响其余步骤。

### 导入时做了什么

| 宝塔里的 | 在这里变成 |
| --- | --- |
| PHP 8.1 及以上的站点 | 同版本的 PHP 站点。节点没有安装该版本时，预览里会直接提示先安装，不会创建站点 |
| PHP 5.6 – 8.0 的站点 | PHP 站点 + 「旧版 PHP」容器（首次使用自动安装）。镜像拉不到时会说明原因，伪静态和反向代理照常生效，站点先用面板自带的 PHP 运行，处理好后在站点设置的「PHP 版本」里切换 |
| 纯静态站点 | 静态站点 |
| 整站转发到本机端口的项目（Node、Java 等） | 反向代理站点，指向同一个端口。后端进程不迁移，可以用「进程守护」拉起 |
| 其余域名 | 站点的附加域名（只取 80 / 443 端口上的） |
| nginx 伪静态 | 「站点增强」里的伪静态规则，原样带入 |
| 按路径的反向代理 | 「站点增强」里的反向代理规则（Host、WebSocket、内容替换一并带入；缓存和高级配置不带） |
| 证书（导出时加了 `--with-secrets`） | 作为自定义证书安装；不含自动续签，到期前需重新签发 |
| 站点文件 | 解压到站点目录并改成站点用户所有。运行目录为 `/` 时放进 `public/`；否则整个项目放进站点目录，`public` 指向运行目录 |
| 关联的 MySQL 库 | 为该站点新建一个数据库（由 MariaDB 11 容器提供）并导入数据 |
| 站点配置文件里的数据库连接信息 | 改成新库的地址、端口、库名、用户名和密码（见下一节） |
| Shell 脚本、访问 URL 两类计划任务 | 「计划任务」里的同名任务 |

### 自动改写数据库配置

新库在容器里，地址、端口和密码都与宝塔上不同。站点文件和数据库都导入成功后，面板会在站点目录里找下面这些文件，把里面的数据库连接信息改成新的：

| 程序 | 文件（相对运行目录） | 改写的项 |
| --- | --- | --- |
| WordPress | `wp-config.php` | `DB_NAME`、`DB_USER`、`DB_PASSWORD`、`DB_HOST`（写成 `地址:端口`） |
| Laravel | `.env`，或运行目录上一级的 `.env` | `DB_HOST`、`DB_PORT`、`DB_DATABASE`、`DB_USERNAME`、`DB_PASSWORD` |
| ThinkPHP 6 / 8 | 同上的 `.env` 里的 `[DATABASE]` 段 | `HOSTNAME`、`HOSTPORT`、`DATABASE`、`USERNAME`、`PASSWORD` |
| ThinkPHP | `config/database.php`、`application/database.php` | `hostname`、`hostport`、`database`、`username`、`password`（只改直接写成字符串的值，用 `env()` 读取的不动） |
| DedeCMS | `data/common.inc.php` | `$cfg_dbhost`、`$cfg_dbname`、`$cfg_dbuser`、`$cfg_dbpwd` |
| Discuz | `config/config_global.php` | 主库（`['db']['1']`）的 `dbhost`、`dbname`、`dbuser`、`dbpw` |

规则：

- **只改指向被导入那个库的文件。** 文件里现在写的库名必须等于这个库在宝塔上的名字；写的是别的库，就不动它，并在导入结果里说明。
- **原文件先另存。** 改写前的文件保存在节点的 `/var/lib/dockpanel/plus/bt-dbconf/<域名>/<时间>/`，只有 root 能读，不在网站目录里（里面有旧服务器的数据库密码，不能被访问到）。需要还原时把它拷回去即可。导入页的「另存的原配置文件」列出哪些站点还留着这些文件，确认新站点运行正常后在那里删除。
- **GBK 等非 UTF-8 编码的文件也能改。** 老版本的 DedeCMS、Discuz 配置文件常是 GBK 编码：这类文件按字节处理，只替换连接信息那几处，其余字节（包括中文注释）原样保留。唯一的例外是新数据库密码里含有非英文字符时不改，并在结果里说明。
- 文件的属主和权限不变；超过 1 MB、不是文本、或是指向站点目录之外的链接的文件不处理。
- 导入结果里会逐个列出改了哪个文件的哪些项；没有找到能改的文件时也会明说，这时需要手工修改。
- 不想让面板改配置文件，导入前关掉「自动改写站点的数据库配置」。

其它程序（自研项目、把连接信息写在别处的框架、Java / Node 项目的配置）不在识别范围内，仍需手工修改。

### 撤销一次导入

导入页的「已导入的站点」列出本节点上由导入创建、现在还在的站点。「撤销导入」会删除这个站点，连同它的文件、数据库、证书和另存的原配置文件，相当于回到导入之前，可以改好选项后重新导入。

- 只有导入它的那个账号能撤销。站点归导入它的账号所有；别的管理员在列表里能看到这条导入是谁做的，但不能撤销。
- 只删除这次导入自己创建的站点。导入时因为同名站点已存在而被跳过的，没有记录，也不会被撤销动到。
- 导入之后在这个站点上做的改动（新上传的文件、新写入的数据）会一起丢失，撤销前请确认。
- 站点导入后改过域名的，不再自动撤销，需要在「站点」页手动删除。
- 计划任务是单独导入的，不在撤销范围内，在「计划任务」页删除。
- 迁移包和宝塔上的原站点都不受影响。

### 导入之后的清理

- 数据库导入成功后，面板会删掉为这次导入暂存的导出文件（`/var/backups/dockpanel/databases/<库名>/bt-import-*.sql.gz`）。导入失败时它会保留，方便在「数据库」页重试；它不会被异地备份当成备份上传。
- 迁移包本身不会自动删除。导入页的「节点上现有的迁移包」列出收件目录里的每个包、大小、是否含私钥，确认新站点正常后在那里删除。删除只作用于收件目录 `/var/backups/dockpanel/bt-import/` 里的目录，已经导入的站点不受影响。

### 导入之后必须手工处理的

- **没被自动改写的数据库连接信息。** 导入结果里没有出现「数据库配置」这一行，或提示需要手工修改时，按结果里给出的新地址和端口修改站点的配置文件，密码在「数据库」页查看。
- **计划任务脚本里的路径。** 引用 `/www/wwwroot/...` 的脚本要改成 `/var/www/域名/public`。
- **不迁移的内容：** 重定向、目录密码保护、子目录绑定、防盗链、Apache 的 `.htaccess`、反代缓存、FTP 账号、宝塔内置的备份 / 日志切割任务、非 MySQL 数据库、远程数据库。预览里会逐站点列出。
- **每小时建站数量限制。** 面板默认限制每个账号每小时新建 3 个站点（安全设置里的 `security_site_rate_limit`）。批量迁移前先调高，否则超出的站点会失败；导入页面会提前提醒。
- 站点文件里的 `.user.ini` 如果写着 `open_basedir`，导入时会去掉这一项：它指的是旧服务器的目录，留着的话 PHP 会拒绝打开网站的任何文件。其余设置保留。
- 绑定在 80、443 以外端口的域名不迁移，预览里会列出来。
- 同一个计划任务重复导入不会多出一份（名称、周期、内容都相同就算同一个）。
- 已存在同名站点时不会覆盖，该站点会被跳过。
- 导入完成并确认无误后，删除节点上的迁移包（里面有站点文件、数据库，以及可能的密码和私钥）。
- 装上迁移来的证书后，面板会把该站点的 HTTP 访问跳转到 HTTPS。

## 10. 通过宝塔 API 直接拉取

不想登录宝塔主机跑脚本时，可以让本面板直接从宝塔拉取。入口同样是「从宝塔导入」，页面上的「方式一」。拉取的结果就是第 9 节那种迁移包（放在 `/var/backups/dockpanel/bt-import/api-主机-时间/`），之后的预览、勾选、导入完全一样。

### 准备

1. 在宝塔「面板设置 → API 接口」里开启 API，记下接口密钥。
2. 把**运行本面板节点的出口 IP**加入 API 的 IP 白名单。IP 不对时，页面会显示宝塔看到的 IP，照着加即可。
3. 在页面里填宝塔面板地址（如 `https://1.2.3.4:8888`，不需要带安全入口）和密钥，点「测试连接」。宝塔默认是自签名证书，所以「跳过证书校验」默认勾选。

密钥只在这次操作中使用：由页面随请求发给节点，不写入数据库、配置文件或日志。迁移完成后建议在宝塔里关闭 API 或重置密钥。

### 对宝塔做了什么

| 内容 | 做法 | 是否改动宝塔 |
| --- | --- | --- |
| 站点、域名、PHP 版本、运行目录 | 读取列表接口 | 否 |
| 伪静态、反向代理 | 读取对应的配置文件内容 | 否 |
| 证书和私钥 | 读取站点的 SSL 信息 | 否 |
| 数据库清单、计划任务 | 读取列表接口 | 否 |
| 站点文件、数据库数据 | 下载宝塔上**最新的一份本地备份** | 否 |
| 没有备份，或最新的一份超过一天 | 只有勾选「没有一天内的备份时让宝塔新建」才会调用宝塔自己的备份功能 | 会新增备份文件，留在宝塔的备份列表里，不会自动删除 |

数据库密码不会被拉取（导入时本来就会生成新库和新密码）。

### 与导出脚本相比的限制

- 站点文件和数据库来自**备份**，不是此刻的实时内容。要最新数据，先在宝塔里备份一次，或勾选让宝塔新建备份。用到超过一天的旧备份时，记录和预览里会写明它的日期。
- 只支持宝塔「网站」列表里的站点（PHP、静态、反代）。Node / Java / Go / Python 项目不在其中。
- 不包含重定向、目录密码保护、防盗链、子目录绑定、FTP 账号。
- 只保存在云存储（七牛、OSS 等）的备份不能用；加了压缩密码的数据库备份不能用；分表导出的数据库备份不能用。
- 站点名含中文或特殊字符的会被跳过，并在预览里提醒。

需要以上任何一项时，请改用导出脚本。

### 磁盘空间与中断

- 开始拉取前，备份目录所在磁盘的可用空间不足 1 GB 会直接拒绝。
- 每个文件下载前按“文件大小的两倍 + 1 GB”检查可用空间（旧版宝塔的 zip 要在下载后转换，两份会同时存在一小会儿）。不够时跳过这个文件并在记录里说明，其余照常。
- 拉取途中代理程序重启，任务会中断。重启后查询这个任务会得到“已中断”和中断前的最后 200 行记录，已下载的部分留在迁移包目录里；需要重新拉取，不支持断点续传。

### 验证范围

这个功能的接口用法是对照宝塔 11.8.1 的源码写的，并用一个按该版本返回结构编写的仿真 API 做了整链路测试；**还没有对着真实运行的宝塔面板验证过**。第一次使用时先点「测试连接」，再只选一个不重要的站点试拉取。
