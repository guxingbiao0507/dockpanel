//! Rewrite rule presets for common PHP applications, in the form other panels
//! ship them, so rules copied from an existing server paste in unchanged.

#[derive(serde::Serialize, Clone, Copy)]
pub struct Preset {
    pub key: &'static str,
    pub name: &'static str,
    /// Whether the application also needs PATH_INFO switched on.
    pub pathinfo: bool,
    pub rules: &'static str,
}

const FRONT: &str = "location / {\n    try_files $uri $uri/ /index.php?$query_string;\n}\n";

pub fn all() -> Vec<Preset> {
    vec![
        Preset { key: "thinkphp", name: "ThinkPHP", pathinfo: true, rules: "location / {\n    if (!-e $request_filename) {\n        rewrite ^(.*)$ /index.php?s=$1 last;\n        break;\n    }\n}\n" },
        Preset { key: "laravel", name: "Laravel / Lumen", pathinfo: false, rules: FRONT },
        Preset { key: "wordpress", name: "WordPress", pathinfo: false, rules: "location / {\n    try_files $uri $uri/ /index.php?$args;\n}\nrewrite /wp-admin$ $scheme://$host$uri/ permanent;\n" },
        Preset { key: "typecho", name: "Typecho", pathinfo: true, rules: "if (!-e $request_filename) {\n    rewrite ^(.*)$ /index.php$1 last;\n}\n" },
        Preset { key: "discuzx", name: "Discuz! X", pathinfo: false, rules: "rewrite ^([^\\.]*)/topic-(.+)\\.html$ $1/portal.php?mod=topic&topic=$2 last;\nrewrite ^([^\\.]*)/article-([0-9]+)-([0-9]+)\\.html$ $1/portal.php?mod=view&aid=$2&page=$3 last;\nrewrite ^([^\\.]*)/forum-(\\w+)-([0-9]+)\\.html$ $1/forum.php?mod=forumdisplay&fid=$2&page=$3 last;\nrewrite ^([^\\.]*)/thread-([0-9]+)-([0-9]+)-([0-9]+)\\.html$ $1/forum.php?mod=viewthread&tid=$2&extra=page%3D$4&page=$3 last;\nrewrite ^([^\\.]*)/group-([0-9]+)-([0-9]+)\\.html$ $1/forum.php?mod=group&fid=$2&page=$3 last;\nrewrite ^([^\\.]*)/space-(username|uid)-(.+)\\.html$ $1/home.php?mod=space&$2=$3 last;\nrewrite ^([^\\.]*)/blog-([0-9]+)-([0-9]+)\\.html$ $1/home.php?mod=space&uid=$2&do=blog&id=$3 last;\nrewrite ^([^\\.]*)/(fid|tid)-([0-9]+)\\.html$ $1/archiver/index.php?action=$2&value=$3 last;\n" },
        Preset { key: "dedecms", name: "DedeCMS 织梦", pathinfo: false, rules: "rewrite \"^/list-([0-9]+)\\.html$\" /plus/list.php?tid=$1 last;\nrewrite \"^/list-([0-9]+)-([0-9]+)-([0-9]+)\\.html$\" /plus/list.php?tid=$1&totalresult=$2&PageNo=$3 last;\nrewrite \"^/view-([0-9]+)-1\\.html$\" /plus/view.php?arcID=$1 last;\nrewrite \"^/view-([0-9]+)-([0-9]+)\\.html$\" /plus/view.php?arcID=$1&pageno=$2 last;\nrewrite \"^/tags\\.html$\" /tags.php last;\nrewrite \"^/tag-([0-9]+)-([0-9]+)\\.html$\" /tags.php?/$1/$2/ last;\n" },
        Preset { key: "zblog", name: "Z-BlogPHP", pathinfo: false, rules: "if (-f $request_filename/index.html) {\n    rewrite (.*) $1/index.html break;\n}\nif (-f $request_filename/index.php) {\n    rewrite (.*) $1/index.php;\n}\nif (!-f $request_filename) {\n    rewrite (.*) /index.php;\n}\n" },
        Preset { key: "emlog", name: "Emlog", pathinfo: false, rules: "location / {\n    index index.php index.html;\n    if (!-e $request_filename) {\n        rewrite ^/(.+)$ /index.php last;\n    }\n}\n" },
        Preset { key: "ecshop", name: "ECShop", pathinfo: false, rules: "if (!-e $request_filename) {\n    rewrite \"^/index\\.html\" /index.php last;\n    rewrite \"^/category$\" /index.php last;\n    rewrite \"^/category-([0-9]+)-b([0-9]+)(.*)\\.html$\" /category.php?id=$1&brand=$2 last;\n    rewrite \"^/category-([0-9]+)(.*)\\.html$\" /category.php?id=$1 last;\n    rewrite \"^/goods-([0-9]+)(.*)\\.html\" /goods.php?id=$1 last;\n    rewrite \"^/article_cat-([0-9]+)(.*)\\.html$\" /article_cat.php?id=$1 last;\n    rewrite \"^/article-([0-9]+)(.*)\\.html$\" /article.php?id=$1 last;\n    rewrite \"^/brand-([0-9]+)(.*)\\.html\" /brand.php?id=$1 last;\n}\n" },
        Preset { key: "pbootcms", name: "PbootCMS", pathinfo: false, rules: "location / {\n    if (!-e $request_filename) {\n        rewrite ^/(.*)$ /index.php?p=$1 last;\n    }\n}\n" },
        Preset { key: "phpcms", name: "PHPCMS V9", pathinfo: false, rules: "location / {\n    rewrite ^(.*)show-([0-9]+)-([0-9]+)\\.html$ $1/show.php?itemid=$2&page=$3;\n    rewrite ^(.*)list-([0-9]+)-([0-9]+)\\.html$ $1/list.php?catid=$2&page=$3;\n    rewrite ^(.*)show-([0-9]+)\\.html$ $1/show.php?specialid=$2;\n}\n" },
        Preset { key: "codeigniter", name: "CodeIgniter", pathinfo: true, rules: "location / {\n    if (!-e $request_filename) {\n        rewrite ^/(.*)$ /index.php/$1 last;\n        break;\n    }\n}\n" },
        Preset { key: "yii2", name: "Yii2", pathinfo: false, rules: FRONT },
        Preset { key: "drupal", name: "Drupal", pathinfo: false, rules: "location / {\n    try_files $uri /index.php?$query_string;\n}\n" },
        Preset { key: "shopxo", name: "ShopXO", pathinfo: true, rules: "location / {\n    if (!-e $request_filename) {\n        rewrite ^(.*)$ /index.php?s=$1 last;\n        break;\n    }\n}\n" },
        Preset { key: "crmeb", name: "CRMEB", pathinfo: true, rules: "location / {\n    if (!-e $request_filename) {\n        rewrite ^(.*)$ /index.php?s=$1 last;\n        break;\n    }\n}\n" },
        Preset { key: "mvc", name: "通用单入口 (index.php)", pathinfo: false, rules: FRONT },
        Preset { key: "spa", name: "前端单页应用 (Vue / React)", pathinfo: false, rules: "location / {\n    try_files $uri $uri/ /index.html;\n}\n" },
    ]
}
