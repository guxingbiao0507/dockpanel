# 单点登录

让大家用公司的统一账号登录面板。支持四种格式：

| 格式 | 适合 | 登录方式 |
| --- | --- | --- |
| OpenID Connect | authentik、Keycloak、Azure AD（Entra ID）、Okta 等，**能选就优先选它** | 点按钮跳转 |
| OAuth 2.0 | 只提供 OAuth 2.0 的服务 | 点按钮跳转 |
| SAML 2.0 | 只提供 SAML 的服务 | 点按钮跳转 |
| LDAP / AD | OpenLDAP、AD、authentik 的 LDAP outpost | 在登录页输入目录里的用户名和密码 |

四种格式都用真实的 authentik 2026.11 走过完整登录。其他产品按标准实现，没有逐个实测。

面板自己的密码登录一直保留，登录服务出故障时仍然能进面板。

## 开始之前

在面板设置里填好**面板地址**：大家平时打开面板用的完整地址，例如 `https://panel.example.com:8443`。登录服务要靠它跳回来。没填时，「单点登录」页面会提示并可以直接填写。没有配置启动参数 `BASE_URL` 时，原版的 Google、GitHub、GitLab 登录也使用这个地址。

## authentik 的设置步骤

下面用 `https://sso.example.com` 代表 authentik，标识填 `authentik`。面板的「单点登录」页面会显示要填到对方那边的地址，照着复制即可。

### OpenID Connect

1. authentik：应用程序 → 用向导创建，类型选 OAuth2/OpenID，客户端类型选「机密」，要选一个签名密钥。
2. 重定向 URI 填 `面板地址/api/plus/sso/authentik/callback`，匹配方式选「严格」。
3. 面板：单点登录 → `+ OpenID Connect`，填 Issuer 地址 `https://sso.example.com/application/o/应用标识/`、Client ID、Client Secret。

用户组不用另外设置，authentik 默认会在 `profile` 里带上。

### OAuth 2.0

authentik 一侧同上。面板选 `+ OAuth 2.0`：

- 授权地址 `https://sso.example.com/application/o/authorize/`
- 令牌地址 `https://sso.example.com/application/o/token/`
- 用户信息地址 `https://sso.example.com/application/o/userinfo/`
- Scopes `openid email profile`，唯一标识字段 `sub`

### SAML 2.0

1. authentik：创建 SAML 提供程序，ACS URL 填 `面板地址/api/plus/sso/authentik/acs`，受众填 `面板地址/api/plus/sso/authentik/metadata`，服务提供程序绑定选 **Post**，选好签名证书并对断言签名。
2. 面板：`+ SAML 2.0`，元数据地址填 `https://sso.example.com/application/saml/应用标识/metadata/`。面板访问不到 authentik 时，把元数据内容粘贴进来。

### LDAP

1. authentik：创建 LDAP 提供程序和 LDAP outpost，给一个服务账号「搜索完整 LDAP 目录」权限。
2. 面板：`+ LDAP / AD`，地址 `ldaps://outpost地址:636`，Base DN 与提供程序里的一致，查询账号填 `cn=服务账号,ou=users,Base DN`。

AD 的用户过滤条件可以写 `(&(objectClass=user)(sAMAccountName={user}))`。

保存后点「测试」：会真的连过去，核对地址、证书和密钥；LDAP 还可以查一个用户名，看读到的邮箱和用户组。

## 谁能登录

- **已经绑定的人**直接进入绑定的账号。认的是对方的唯一标识，改邮箱、改名不影响。
- **面板里已有相同邮箱的账号**：默认不匹配，由本人登录后到「我的账号」绑定。可以改成自动匹配，但管理员账号、邮箱没验证过的账号永远不会自动匹配。
  - authentik 默认说邮箱「未验证」，所以选「已验证时」不会生效；确定 authentik 里的邮箱都由管理员管理时，选「信任全部邮箱」。
- **面板里没有账号**：默认拒绝；可以改成自动创建普通用户或客户账号。
- **允许登录的用户组**：填了以后，不在组里的人进不来。
- **管理员组**：自动创建时，组里的人成为管理员。打开「每次登录按用户组更新角色」后，进组即升、离组即降（最后一个管理员不会被降）。

管理员想用单点登录：先用密码登录，到「我的账号」绑定一次，需要再输一次当前密码或两步验证码。

## 安全

- IP 白名单、停用账号、管理员审批、锁定状态同样有效；开了两步验证的账号，单点登录后仍要输入验证码。
- 密钥加密保存，不会再显示；改了服务地址要重新填写，免得把密钥发给别的地址。
- 默认只接受 `https` 和 `ldaps`（或 StartTLS）。
- 修改或重置面板密码，会清掉本人自己添加的绑定，以及自动创建时邮箱没有经过验证的绑定。
- 在登录服务那边停用某人后，已经登录的会话最多还能用 2 小时。要立刻退出：单点登录 →「已绑定」→「解除并下线」。开着按邮箱匹配时，他再次登录会重新绑定，要彻底拦住请停用面板账号。
- 停用或删除一个登录方式，会让绑定了它的人立即下线（正在操作的管理员除外）。
- LDAP 的管理员组请写完整 DN：只写组名，会匹配到目录里任何位置的同名组。
- 登录、被拒、绑定、改角色都有审计记录。

## 没有做的

登录服务通知面板退出（单点登出）、自动同步用户目录（SCIM）、强制只能用单点登录。
