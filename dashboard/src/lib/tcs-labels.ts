export const TCS_CATEGORY_LABELS: Readonly<
  Record<string, { readonly ja: string; readonly en: string }>
> = {
  // The store is a サービス surface (see i18n/ja.ts vocabulary contract) —
  // the generic category chip must not switch nouns mid-panel.
  service: { ja: "サービス", en: "Services" },
  app: { ja: "アプリ", en: "Apps" },
  building_block: { ja: "基盤", en: "Building blocks" },
  communication: { ja: "コミュニケーション", en: "Communication" },
  developer: { ja: "開発", en: "Developer" },
  example: { ja: "サンプル", en: "Examples" },
  personal: { ja: "パーソナル", en: "Personal" },
  productivity: { ja: "仕事・文書", en: "Productivity" },
  social: { ja: "コミュニティ", en: "Community" },
  starter: { ja: "スターター", en: "Starter" },
  templates: { ja: "テンプレート", en: "Templates" },
  storage: { ja: "ストレージ", en: "Storage" },
  tools: { ja: "ツール", en: "Tools" },
  workspace: { ja: "ワークスペース", en: "Workspace" },
};

export const TCS_BADGE_LABELS: Readonly<
  Record<string, { readonly ja: string; readonly en: string }>
> = {
  official: { ja: "公式", en: "Official" },
};
