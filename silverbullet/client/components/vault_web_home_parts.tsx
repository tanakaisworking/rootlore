// vault-web: ホームと統計タブで共通の、見出しつきの欄と注記。
import type { ComponentChildren } from "preact";

export function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section className="vw-home-section">
      <div className="vw-home-section-header">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Note({ children }: { children: ComponentChildren }) {
  return <p className="vw-home-note">{children}</p>;
}
