import Link from "next/link";
import Image from "next/image";
import { navigation, projectLinks } from "@/app/(home)/site";
import type { ReactNode } from "react";

import { initialStars } from "./stars";
import { icons, type IconName } from "./icons";
import {
  githubUrl,
  highlight,
  installCommands,
  linkProps,
  markUrl,
  sdks,
  sdkSlugs,
  type SdkHomeContent,
  type SdkSlug,
} from "./sdks";
import { SdkHomeMount } from "./SdkHomeMount";
import styles from "./theme.module.css";

function Icon({ id }: { id: IconName }) {
  return (
    <svg
      className={styles.shIcon}
      data-icon={id}
      viewBox="0 0 24 24"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: icons[id] }}
    />
  );
}

function Mark({ slug }: { slug: SdkSlug }) {
  return (
    <Image
      unoptimized
      className={styles.shMark}
      src={markUrl(slug)}
      alt=""
      width={24}
      height={24}
    />
  );
}

function Code({ code }: { code: string }) {
  return highlight(code).map((token, index) => (
    <span key={index} className={token.className && styles[token.className]}>
      {token.text}
    </span>
  ));
}

export interface SdkHomeProps {
  content: SdkHomeContent;
  children?: ReactNode;
  /** Use "div" when a parent layout already renders <main>. */
  as?: "main" | "div";
}

export function SiteHeader({ current }: { current: "/" | "/blog" }) {
  const slug = "sandbox";
  const { name } = sdks[slug];

  return (
    <header className={styles.shHeader}>
      <Link className={styles.shSummary} href="/">
        <Mark slug={slug} />
        {name}
      </Link>
      <nav className={styles.shNav} aria-label="Main">
        {navigation.map(({ href, label }) => (
          <a key={href} href={href} aria-current={current === href ? "page" : undefined}>
            {label}
          </a>
        ))}
      </nav>
      <a
        className={`${styles.shGithubLink} ${styles.shPill}`}
        {...linkProps(githubUrl(slug))}
        aria-label={`${name} on GitHub, ${initialStars[slug]} stars`}
      >
        <Icon id="github" />
        <span>GitHub</span>
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
          <path d="m12 2 3.1 6.3 7 1-5.1 5 1.2 7L12 18l-6.2 3.3 1.2-7-5.1-5 7-1z" />
        </svg>
        <span data-sh-stars="">{initialStars[slug]}</span>
      </a>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer data-sdk-footer="">
      <nav aria-label="Project">
        <Link href="/">
          <Mark slug="sandbox" />
          Sandbox SDK
        </Link>
        {projectLinks.map(({ href, label }) => (
          <a key={href} {...linkProps(href)}>
            {label}
          </a>
        ))}
      </nav>
      <nav aria-label="Other SDKs">
        <span>Other SDKs</span>
        {sdkSlugs
          .filter((id) => id !== "sandbox")
          .map((id) => (
            <a key={id} {...linkProps(sdks[id].href)}>
              <Mark slug={id} />
              {sdks[id].name}
            </a>
          ))}
        <small>© 2026 Polished · MIT License</small>
      </nav>
    </footer>
  );
}

export function BlogLayout({ children }: { children: ReactNode }) {
  return (
    <div className={styles.sdkHome} data-sdk="sandbox">
      <SiteHeader current="/blog" />
      <div className={styles.shSlot}>{children}</div>
      <SiteFooter />
      <SdkHomeMount />
    </div>
  );
}

export function SdkHome({ content, children, as: Main = "main" }: SdkHomeProps) {
  const { slug, example, alternateCopy } = content;

  return (
    <div className={styles.sdkHome} data-sdk={slug}>
      <SiteHeader current="/" />
      <Main className={styles.shMain}>
        <div className={styles.shSplit}>
          <div className={styles.shAside}>
            <div className={styles.shHero}>
              <h1>
                {content.headline[0]}
                <br />
                <span>{content.headline[1]}</span>
              </h1>
              <p>{content.description}</p>
              <div className={styles.shActions}>
                <a
                  className={`${styles.shPill} ${styles.shPrimary}`}
                  {...linkProps(content.primary.href)}
                >
                  {content.primary.label}
                </a>
                <a className={styles.shJump} href="#sdk-example">
                  View example
                </a>
              </div>
            </div>
          </div>

          <div className={styles.shArticle}>
            <div className={styles.shDemo}>
              <section className={styles.shInstall}>
                <h2 className={styles.shSr}>Installation</h2>
                <div className={styles.shPanel}>
                  <div className={styles.shTabs} role="group" aria-label="Package manager">
                    {installCommands(slug).map(({ manager }, index) => (
                      <button
                        key={manager}
                        type="button"
                        data-sh-manager={manager}
                        aria-pressed={index === 0}
                      >
                        {manager}
                      </button>
                    ))}
                  </div>
                  {installCommands(slug).map(({ manager, command }, index) => (
                    <div
                      key={manager}
                      className={styles.shShell}
                      data-sh-install={manager}
                      hidden={index !== 0}
                    >
                      <span aria-hidden="true">$</span>
                      <code>{command}</code>
                    </div>
                  ))}
                  <button
                    type="button"
                    className={styles.shCopyBtn}
                    data-sh-copy="install"
                    aria-label="Copy install command"
                    title="Copy install command"
                  >
                    <Icon id="copy" />
                  </button>
                </div>
              </section>
              <section className={styles.shExample} id="sdk-example" tabIndex={-1}>
                <h2 className={styles.shSr}>{example.title}</h2>
                <div className={styles.shPanel}>
                  <div className={styles.shFile}>
                    <span>{example.file}</span>
                    <button
                      type="button"
                      className={styles.shExpand}
                      aria-expanded="false"
                      aria-controls="sdk-example-code"
                    >
                      Show setup
                    </button>
                    <button
                      type="button"
                      className={styles.shCopyBtn}
                      data-sh-copy="example"
                      data-sh-value={example.code}
                      aria-label="Copy example"
                      title="Copy example"
                    >
                      <Icon id="copy" />
                    </button>
                  </div>
                  <pre id="sdk-example-code" tabIndex={0} aria-label={`${example.title} code`}>
                    <code className={styles.shSnippet}>
                      <Code code={example.snippet} />
                    </code>
                    <code className={styles.shFull} hidden>
                      <Code code={example.code} />
                    </code>
                  </pre>
                  <details className={styles.shRun}>
                    <summary>
                      <span>
                        <Icon id="play" />
                        Run example
                      </span>
                      <small>Simulated output · memory()</small>
                    </summary>
                    <div>
                      <code>$ bun example.ts</code>
                      <samp>{example.output}</samp>
                      <p>
                        The command read <code>hi.txt</code>. The sandbox was destroyed when the
                        script ended.
                      </p>
                    </div>
                  </details>
                </div>
              </section>
            </div>
            <div className={styles.shNote}>
              <p>{example.intro}</p>
              {alternateCopy && (
                <button
                  type="button"
                  className={styles.shAlternate}
                  data-sh-copy="alternate"
                  data-sh-value={alternateCopy.value}
                >
                  <Icon id="copy" />
                  {alternateCopy.label}
                </button>
              )}
            </div>
            {children && <div className={styles.shSlot}>{children}</div>}
          </div>
        </div>
      </Main>

      <SiteFooter />
      <div className={styles.shMessage} role="status" />
      <SdkHomeMount />
    </div>
  );
}
