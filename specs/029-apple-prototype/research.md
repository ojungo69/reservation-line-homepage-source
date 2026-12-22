# 配布と利用の境界
- [Appleの非公開配信](https://developer.apple.com/jp/help/app-store-connect/manage-your-apps-availability/set-distribution-methods/) は配布先を指定する。本番候補は導入する組織のApple Business組織ID宛てのカスタムアプリ。リンクを知る全員が入手できる[非表示アプリ](https://developer.apple.com/jp/support/unlisted-app-distribution/)とは用途が異なる。
- 導入する組織で[既存登録と組織確認](https://support.apple.com/ja-jp/guide/business/axm402206497/web)を行う。私物iPhoneには[ユーザー登録](https://support.apple.com/ja-jp/guide/business/axma9a72e8a5/web)を検討する。私物端末に店舗の共有資格情報を入れず、個人の在籍・所属確認、停止とセッション失効を用意する。
- 既存WebのCookie前提の処理をそのままネイティブに持ち込まない。将来、個人認証から既存の役割・店舗のサーバー照合までを別途検証する。D1への直接接続と共通秘密の埋め込みは禁止。通知はデモに含めない。
- [審査要件](https://developer.apple.com/jp/app-store/review/guidelines/)に備え、実利用者の情報を含まない審査用環境を準備する。試作の役割切替は製品に含めない。
