# Specification Quality Checklist: 管理画面のメニューの選択を、種類ごとにまとめて選びやすくする

**Purpose**: Validate specification completeness and quality before proceeding to planning
**Created**: 2026-12-06
**Feature**: [spec.md](../spec.md)

## Content Quality

- [x] No implementation details (languages, frameworks, APIs)
- [x] Focused on user value and business needs
- [x] Written for non-technical stakeholders
- [x] All mandatory sections completed

## Requirement Completeness

- [x] No [NEEDS CLARIFICATION] markers remain
- [x] Requirements are testable and unambiguous
- [x] Success criteria are measurable
- [x] Success criteria are technology-agnostic (no implementation details)
- [x] All acceptance scenarios are defined
- [x] Edge cases are identified
- [x] Scope is clearly bounded
- [x] Dependencies and assumptions identified

## Feature Readiness

- [x] All functional requirements have clear acceptance criteria
- [x] User scenarios cover primary flows
- [x] Feature meets measurable outcomes defined in Success Criteria
- [x] No implementation details leak into specification

## Notes

- このプロジェクトの spec の書き方（公開 source の specs/010-same-phone-notice・011-reservation-menu-change・012-admin-menu-list）に合わせ、既存の部品名（`ServicePicker`、`categoryOfName`、`settings.stores`、`components/ui/select.tsx`）と、守るべき文書（`DESIGN.md`、憲法）への参照は残した。どれも「何を守るか・どこを変えないか」を指し、作り方は決めていない。高さの置き方（内側の枠をやめた後に、件数と合計を見える位置に残す方法）は、あえて spec では決めず、plan.md で測定して決める（Clarifications 4）。
- オーナーにしか決められない点は、お客様に届く文言・本番での有効化・本番のデータ・費用のほか、憲法 VIII と流れの 6 が定める「本番の画面が変わる共有部品の変更」（`ServicePicker` は本番の作成パネルと共有で、この機能は本番の見た目を変える）。この 1 点（憲法 VIII の 2 つ目の文）は、オーナーが 2026-12-06 に、この改善そのものを依頼し、管理画面だけの変更を確認用環境で確かめた後に本番へ出すことを承認済み（公開 source の specs/012-admin-menu-list と同じ記録）なので、新しい承認の確認は作らず、spec.md の Clarifications に記録した。ほかの判断は、2026-12-06 にオーナーが任せたので、Clarifications に実装者の判断として記録した。残る [NEEDS CLARIFICATION] は無い。なお、VIII の 1 つ目の MUST（共有部品は追加の任意の prop に留める）は満たさず、`ServicePicker` の既定の出力の変更として plan.md の Complexity Tracking に理由と代わりの案を記録した。オーナーの実機の確認は、昇格の条件にせず、tasks.md の T031 に日付つきで書く（確認していなければ「未確認」。Android と、Chrome・オーナーの Mac の Safari 以外の PC のブラウザも「未確認」と書く）。
- 実装者の判断のうち、依頼の文より先へ進めたもの: 見出しを出さないときは前置きを除かない、前置きを除くと空になる名前は全名、設定に無い店舗のメニューがあれば平らな一覧にする保険、絞り込みの選択欄は店舗名を足さない（範囲外）。
