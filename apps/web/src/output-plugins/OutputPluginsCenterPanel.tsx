import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Code2,
  Copy,
  FolderOpen,
  RefreshCw
} from 'lucide-react';
import { Switch } from 'antd';
import {
  BUILTIN_GEN_UI_PLUGIN_ID,
  isOutputPluginSupportedOnChannel,
  localizeOutputPluginDisplay,
  type OutputPluginCatalogItem
} from '@agent-dock/agent-dock-shared';
import { api } from '../api';
import { Disclosure } from '../Disclosure';
import { HoverTooltip } from '../HoverTooltip';
import { Spinner } from '../Loaders';
import { ASK_USER_QUESTION_CONFIG_QUERY_KEY } from '../AskUserQuestionSettingsPanel';
import { SettingsDisclosureSection } from '../settings/SettingsPrimitives';
import { PluginIcon } from './PluginIcon';
import { OUTPUT_PLUGINS_QUERY_KEY, useOutputPluginsCatalog } from './useOutputPlugins';
import { bi, useBi, useLocale } from '../i18n';

const getDeclarativeTemplateJson = () => bi("{\n  \"id\": \"local:release-signoff\",\n  \"name\": \"发版评审签核卡\",\n  \"description\": \"在正式发版或切换流量前，让负责人在 Web 或飞书一键签核并附加变更窗口说明。\",\n  \"icon\": \"check-square\",\n  \"tagName\": \"agentdock-release-signoff\",\n  \"version\": \"1.0.0\",\n  \"defaultEnabled\": false,\n  \"kind\": \"action-card\",\n  \"card\": {\n    \"accentTone\": \"sky\",\n    \"headerTitle\": \"发版评审签核\",\n    \"allowNote\": true,\n    \"notePlaceholder\": \"可选：补充灰度比例或发布窗口说明…\",\n    \"actions\": [\n      { \"value\": \"approve\", \"label\": \"签核放行\", \"style\": \"primary\" },\n      { \"value\": \"hold\", \"label\": \"暂缓发布\", \"style\": \"danger\" }\n    ]\n  }\n}", "{\n  \"id\": \"local:release-signoff\",\n  \"name\": \"Release Sign-Off Card\",\n  \"description\": \"Request one-click approval in Web or Lark before cutting a release or shifting traffic.\",\n  \"icon\": \"check-square\",\n  \"tagName\": \"agentdock-release-signoff\",\n  \"version\": \"1.0.0\",\n  \"defaultEnabled\": false,\n  \"kind\": \"action-card\",\n  \"card\": {\n    \"accentTone\": \"sky\",\n    \"headerTitle\": \"Release Sign-Off\",\n    \"allowNote\": true,\n    \"notePlaceholder\": \"Optional: rollout percentage or release window…\",\n    \"actions\": [\n      { \"value\": \"approve\", \"label\": \"Approve Release\", \"style\": \"primary\" },\n      { \"value\": \"hold\", \"label\": \"Hold Release\", \"style\": \"danger\" }\n    ]\n  }\n}");

function CopyMiniButton({ text, label }: { text: string; label: string }) {
  const L = useBi();
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    }).catch(() => undefined);
  };
  return (
    <HoverTooltip content={copied ? L("已复制", "Copied") : label}>
      <button
        type="button"
        aria-label={label}
        onClick={handleCopy}
        className="ui-press inline-flex h-9 shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-[rgb(var(--surface))] px-2.5 text-[12px] font-medium text-zinc-600 hover:border-zinc-300 hover:text-zinc-900 sm:h-6 sm:px-2 sm:text-[11px]"
      >
        {copied ? <Check size={11} className="text-emerald-600"/> : <Copy size={11}/>}
        <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
      </button>
    </HoverTooltip>
  );
}

function PluginCatalogCard({
  plugin,
  checked,
  pending,
  onToggle
}: {
  plugin: OutputPluginCatalogItem;
  checked: boolean;
  pending: boolean;
  onToggle(next: boolean): void;
}) {
  const L = useBi();
  const locale = useLocale();
  const localized = localizeOutputPluginDisplay(plugin, locale);
  const isMarkdownBlocks = plugin.syntaxKind === 'markdown-blocks';
  const larkSupported = isOutputPluginSupportedOnChannel(plugin, 'lark');
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      data-testid={`plugin-center-card-${plugin.id}`}
      data-plugin-id={plugin.id}
      data-plugin-enabled={checked ? 'true' : 'false'}
      data-lark-supported={larkSupported ? 'true' : 'false'}
      className="px-4 py-3.5 transition-colors"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span className={`mt-0.5 shrink-0 ${checked ? 'text-zinc-700' : 'text-zinc-400'}`}>
            <PluginIcon name={plugin.icon} size={15}/>
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="m-0 text-[13px] font-medium text-zinc-900 [overflow-wrap:anywhere]">
                {localized.name}
              </h4>
              {!plugin.builtin && (
                <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  {L("本地扩展", "Local")}
                </span>
              )}
              {!larkSupported && (
                <span
                  data-testid={`plugin-channel-badge-${plugin.id}`}
                  className="inline-flex shrink-0 items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-px text-[10.5px] font-medium text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-300"
                >
                  {L("仅支持 Web / 桌面端 · 飞书通道不支持", "Web & Desktop only · Not supported in Feishu/Lark")}
                </span>
              )}
            </div>
            <p className="mb-0 mt-0.5 text-[12px] leading-[1.45] text-zinc-500 [overflow-wrap:anywhere]">
              {localized.description}
            </p>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(value => !value)}
              className="mt-1.5 inline-flex items-center gap-1 text-[11.5px] text-zinc-400 hover:text-zinc-700"
            >
              <ChevronRight size={12} className={`shrink-0 transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`}/>
              <span>{isMarkdownBlocks ? L("语法与提示词", "Syntax & prompt") : L("协议与提示词", "Protocol & prompt")}</span>
            </button>
          </div>
        </div>
        <Switch
          className="mt-0.5 shrink-0"
          aria-label={L(`全局默认开关：${localized.name}`, `Global default toggle: ${localized.name}`)}
          checked={checked}
          loading={pending}
          onChange={onToggle}
        />
      </div>

      <Disclosure open={expanded} unmountOnClose>
        <div className="mt-3 space-y-2.5 border-t border-zinc-100 pt-3 pl-6">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
            <code className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-zinc-700">
              {isMarkdownBlocks
                ? (plugin.id === BUILTIN_GEN_UI_PLUGIN_ID ? '```openui / ```a2ui' : '```metrics / ```steps')
                : `<${plugin.tagName}>`}
            </code>
            <span>v{plugin.version}</span>
            <span className="text-zinc-400">·</span>
            <span>
              {larkSupported
                ? L("支持通道：Web / 桌面端 / 飞书", "Channels: Web / Desktop / Feishu & Lark")
                : L("支持通道：Web / 桌面端（飞书通道不支持）", "Channels: Web & Desktop only (Not supported in Feishu/Lark)")}
            </span>
            {plugin.sourcePath && (
              <span className="truncate font-mono text-[10.5px] text-zinc-400">{plugin.sourcePath}</span>
            )}
          </div>
          {plugin.protocolExample && (
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-zinc-500">
                  {isMarkdownBlocks ? L("Markdown 示例", "Markdown Example") : L("XML 输出示例", "XML Example")}
                </span>
                <CopyMiniButton
                  text={plugin.protocolExample}
                  label={isMarkdownBlocks ? L("复制语法示例", "Copy Syntax Example") : L("复制 XML 示例", "Copy XML Example")}
                />
              </div>
              <pre className="m-0 mt-1 overflow-x-auto rounded-lg border border-zinc-200/80 bg-[rgb(var(--bg))] p-2.5 font-mono text-[11px] leading-5 text-zinc-700">
                {plugin.protocolExample}
              </pre>
            </div>
          )}
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-zinc-500">{L("按需注入提示词", "On-demand Prompt")}</span>
              <CopyMiniButton text={plugin.promptInstruction} label={L("复制提示词", "Copy Prompt")}/>
            </div>
            <pre className="m-0 mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-zinc-200/80 bg-[rgb(var(--bg))] p-2.5 font-mono text-[11px] leading-5 text-zinc-600 [overflow-wrap:anywhere]">
              {plugin.promptInstruction}
            </pre>
          </div>
        </div>
      </Disclosure>
    </div>
  );
}

/** Agent 设置弹窗内的「交互插件中心」面板（管理所有内置与本地声明式交互/富文本输出插件）。 */
export function OutputPluginsCenterPanel({ flat = false }: { flat?: boolean } = {}) {
  const L = useBi();
  const locale = useLocale();
  const qc = useQueryClient();
  const { query, catalog, plugins } = useOutputPluginsCatalog(true);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string }>();
  const [pendingPluginId, setPendingPluginId] = useState<string>();
  const [templateOpen, setTemplateOpen] = useState(false);

  const togglePlugin = useMutation({
    mutationFn: ({ pluginId, enabled }: { pluginId: string; enabled: boolean }) =>
      api.saveOutputPluginsConfig({ [pluginId]: enabled }),
    onMutate: ({ pluginId }) => {
      setPendingPluginId(pluginId);
      setFeedback(undefined);
    },
    onSuccess: (next, variables) => {
      qc.setQueryData(OUTPUT_PLUGINS_QUERY_KEY, next);
      void qc.invalidateQueries({ queryKey: ASK_USER_QUESTION_CONFIG_QUERY_KEY });
      const target = next.plugins.find(item => item.id === variables.pluginId);
      const targetName = target ? localizeOutputPluginDisplay(target, locale).name : variables.pluginId;
      setFeedback({
        ok: true,
        message: variables.enabled
          ? L(`已默认开启「${targetName}」（仅影响未单独覆写的会话）。`, `Enabled "${targetName}" by default.`)
          : L(`已默认关闭「${targetName}」（未开启时不注入协议）。`, `Disabled "${targetName}" by default.`)
      });
    },
    onError: error => {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) });
    },
    onSettled: () => setPendingPluginId(undefined)
  });

  const reloadLocal = useMutation({
    mutationFn: () => api.reloadOutputPlugins(),
    onMutate: () => setFeedback(undefined),
    onSuccess: next => {
      qc.setQueryData(OUTPUT_PLUGINS_QUERY_KEY, next);
      const localCount = next.plugins.filter(item => !item.builtin).length;
      setFeedback({
        ok: true,
        message: next.warnings.length
          ? L(`已重新扫描本地插件（${localCount} 个扩展，${next.warnings.length} 条告警）。`, `Rescanned local plugins (${localCount} loaded, ${next.warnings.length} warning(s)).`)
          : L(`已重新扫描本地插件，共加载 ${next.plugins.length} 个。`, `Rescanned local plugins: ${next.plugins.length} total.`)
      });
    },
    onError: error => {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  });

  const localPluginsCount = plugins.filter(item => !item.builtin).length;

  return (
    <div data-testid="output-plugins-center" className={flat ? 'space-y-3' : 'flex min-h-0 flex-1 flex-col'}>
      <div className={flat ? '' : 'min-h-0 flex-1 overflow-y-auto px-3.5 py-4 sm:px-5'}>
        <div className={flat ? 'space-y-3' : 'mx-auto max-w-2xl space-y-3'}>
          {query.isLoading ? (
            <div className="flex items-center gap-2 py-6 text-[12px] text-zinc-400">
              <Spinner size={13}/>{L("正在加载交互插件列表…", "Loading output plugins…")}
            </div>
          ) : (
            <>
              <div className="overflow-hidden rounded-xl border border-zinc-200/80 bg-white divide-y divide-zinc-100">
                {plugins.map(plugin => {
                  const isPending = togglePlugin.isPending && pendingPluginId === plugin.id;
                  const checked = isPending && togglePlugin.variables
                    ? togglePlugin.variables.enabled
                    : plugin.globalEnabled;
                  return (
                    <PluginCatalogCard
                      key={plugin.id}
                      plugin={plugin}
                      checked={checked}
                      pending={isPending}
                      onToggle={enabled => togglePlugin.mutate({ pluginId: plugin.id, enabled })}
                    />
                  );
                })}
                <div
                  data-testid="output-plugins-global-scope-banner"
                  className="bg-zinc-50/50 px-4 py-2 text-[11.5px] text-zinc-500"
                >
                  {L("全局默认仅影响未单独覆写的会话；单个会话可在输入框「🧩」菜单中独立调整。", "Global defaults apply only to sessions without per-session overrides.")}
                </div>
              </div>

              <SettingsDisclosureSection
                groupId="output-plugins-local-advanced"
                fieldId="output-plugins-reload"
                icon={FolderOpen}
                defaultOpen={Boolean(catalog?.warnings?.length)}
                title={L("本地声明式插件扩展", "Local Declarative Extensions")}
                customizedCount={localPluginsCount}
                customizedLabel={L(`${localPluginsCount} 个本地扩展`, `${localPluginsCount} local`)}
                description={L("将 JSON 插件清单放入本地目录后点击重新扫描即可热加载，支持 Web 与飞书 2.0 卡片。", "Drop JSON plugin manifests into the local directory and rescan to hot-load.")}
              >
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {catalog?.localDir && (
                      <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-zinc-200/80 bg-zinc-50/75 px-2.5 py-1.5">
                        <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-700">
                          {catalog.localDir}
                        </code>
                        <CopyMiniButton text={catalog.localDir} label={L("复制目录路径", "Copy directory path")}/>
                      </div>
                    )}
                    <button
                      type="button"
                      data-testid="output-plugins-reload"
                      disabled={reloadLocal.isPending}
                      onClick={() => reloadLocal.mutate()}
                      className="ui-press inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 sm:h-8 sm:px-2.5 sm:text-[11.5px]"
                    >
                      <RefreshCw size={11} className={reloadLocal.isPending ? 'animate-spin' : ''}/>
                      <span>{reloadLocal.isPending ? L("扫描中…", "Scanning…") : L("重新扫描", "Rescan")}</span>
                    </button>
                  </div>

                  {Boolean(catalog?.warnings?.length) && (
                    <div className="space-y-1 rounded-lg border border-amber-200 bg-amber-50/70 p-2.5 text-[11.5px] text-amber-800">
                      <div className="flex items-center gap-1.5 font-semibold">
                        <AlertTriangle size={12} className="shrink-0"/>
                        <span>{L(`发现 ${catalog!.warnings.length} 条本地清单加载告警`, `Found ${catalog!.warnings.length} local manifest warning(s)`)}</span>
                      </div>
                      {catalog!.warnings.map((warning, idx) => (
                        <div key={`${warning.file}-${idx}`} className="font-mono text-[11px] leading-4 [overflow-wrap:anywhere]">
                          • {warning.file}：{warning.message}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="pt-1">
                    <button
                      type="button"
                      aria-expanded={templateOpen}
                      onClick={() => setTemplateOpen(value => !value)}
                      className="inline-flex items-center gap-1 text-[11.5px] font-medium text-zinc-500 hover:text-zinc-900"
                    >
                      <ChevronRight size={12} className={`shrink-0 transition-transform duration-150 ${templateOpen ? 'rotate-90' : ''}`}/>
                      <Code2 size={12} className="shrink-0"/>
                      <span>{L("查看声明式插件 JSON 模板", "View JSON Manifest Template")}</span>
                    </button>
                    <Disclosure open={templateOpen} unmountOnClose>
                      <div className="mt-2 space-y-1.5">
                        <div className="flex items-center justify-end">
                          <CopyMiniButton text={getDeclarativeTemplateJson()} label={L("复制模板 JSON", "Copy Template JSON")}/>
                        </div>
                        <pre className="m-0 overflow-x-auto rounded-lg border border-zinc-200/80 bg-[rgb(var(--bg))] p-2.5 font-mono text-[11px] leading-5 text-zinc-700">
                          {getDeclarativeTemplateJson()}
                        </pre>
                      </div>
                    </Disclosure>
                  </div>
                </div>
              </SettingsDisclosureSection>

              {feedback && (
                <div className={`ui-status-banner-in flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px] leading-5 ${
                  feedback.ok
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-red-200 bg-red-50 text-red-700'
                }`}>
                  {feedback.ok
                    ? <Check size={13} className="ui-icon-pop mt-0.5 shrink-0"/>
                    : <AlertTriangle size={13} className="mt-0.5 shrink-0"/>}
                  <span>{feedback.message}</span>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
