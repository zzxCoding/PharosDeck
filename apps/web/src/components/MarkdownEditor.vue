<script setup lang="ts">
import { nextTick, ref } from 'vue';
import Icon from './Icon.vue';
import MarkdownViewer from './MarkdownViewer.vue';

const props = withDefaults(
  defineProps<{
    modelValue: string;
    placeholder?: string;
    rows?: number;
    maxLength?: number;
    compact?: boolean;
  }>(),
  {
    placeholder: '支持 Markdown 格式：记录运维步骤、常用命令、排障指引或注意事项（选填）',
    rows: 8,
    maxLength: 50000,
    compact: false,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();

const mode = ref<'write' | 'preview'>('write');
const textareaRef = ref<HTMLTextAreaElement | null>(null);

const RUNBOOK_TEMPLATE = `## 服务概述
简要说明该系统的业务职责、依赖组件及适用范围。

## 常用操作
- **查看运行状态**：打开主入口或对应监控面板
- **发布 / 重启**：说明变更流程与注意事项

\`\`\`bash
# 示例：健康检查命令
curl -i http://127.0.0.1:8080/healthz
\`\`\`

## 故障排查
| 常见现象 | 可能原因 | 排查与处理方式 |
| --- | --- | --- |
| 接口响应慢 | 数据库锁等待或下游超时 | 查看监控延迟与错误日志，联系负责人 |

> 提示：请勿在操作说明中明文填写账号密码、API Key 或私钥，敏感凭据请统一存入「关联凭据」。`;

function updateText(next: string) {
  emit('update:modelValue', next);
}

function insertSnippet(before: string, after = '', fallbackText = '') {
  mode.value = 'write';
  const el = textareaRef.value;
  const current = props.modelValue ?? '';
  if (!el) {
    updateText(current + before + fallbackText + after);
    return;
  }
  const start = el.selectionStart ?? current.length;
  const end = el.selectionEnd ?? current.length;
  const selected = current.slice(start, end) || fallbackText;
  const next = current.slice(0, start) + before + selected + after + current.slice(end);
  updateText(next);
  void nextTick(() => {
    el.focus();
    const caretStart = start + before.length;
    el.setSelectionRange(caretStart, caretStart + selected.length);
  });
}

function applyTemplate() {
  mode.value = 'write';
  const current = (props.modelValue ?? '').trim();
  updateText(current ? `${current}\n\n${RUNBOOK_TEMPLATE}` : RUNBOOK_TEMPLATE);
  void nextTick(() => textareaRef.value?.focus());
}
</script>

<template>
  <div class="md-editor" :class="{ 'is-compact': compact }">
    <div class="md-editor-bar">
      <div class="md-editor-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          :aria-selected="mode === 'write'"
          class="md-editor-tab"
          :class="{ 'is-active': mode === 'write' }"
          @click="mode = 'write'"
        >
          编写
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="mode === 'preview'"
          class="md-editor-tab"
          :class="{ 'is-active': mode === 'preview' }"
          @click="mode = 'preview'"
        >
          预览
        </button>
      </div>

      <div v-if="mode === 'write'" class="md-editor-tools">
        <button type="button" class="md-tool-btn" title="插入二级标题" @click="insertSnippet('\n## ', '\n', '小节标题')">
          H2
        </button>
        <button type="button" class="md-tool-btn" title="加粗" @click="insertSnippet('**', '**', '重点内容')">
          <b>B</b>
        </button>
        <button type="button" class="md-tool-btn" title="行内代码" @click="insertSnippet('`', '`', 'command')">
          `code`
        </button>
        <button
          type="button"
          class="md-tool-btn"
          title="插入代码块"
          @click="insertSnippet('\n```bash\n', '\n```\n', '# 在此输入命令')"
        >
          代码块
        </button>
        <button
          type="button"
          class="md-tool-btn"
          title="插入无序列表"
          @click="insertSnippet('\n- ', '\n', '操作步骤')"
        >
          列表
        </button>
        <button
          type="button"
          class="md-tool-btn"
          title="插入表格"
          @click="insertSnippet('\n| 项目 | 说明 |\n| --- | --- |\n| ', ' | 填写说明 |\n', '示例项')"
        >
          表格
        </button>
      </div>

      <button
        type="button"
        class="md-template-btn"
        title="插入常用服务操作说明 Markdown 模板"
        @click="applyTemplate"
      >
        <Icon name="FileText" :size="12" />套用模板
      </button>
    </div>

    <textarea
      v-if="mode === 'write'"
      ref="textareaRef"
      class="md-editor-textarea"
      :value="modelValue"
      :rows="rows"
      :maxlength="maxLength"
      :placeholder="placeholder"
      @input="updateText(($event.target as HTMLTextAreaElement).value)"
    />

    <div v-else class="md-editor-preview">
      <MarkdownViewer v-if="modelValue.trim()" :content="modelValue" />
      <div v-else class="md-editor-empty">暂无文档内容，切回「编写」输入 Markdown 或点击右上角「套用模板」。</div>
    </div>

    <div class="md-editor-foot">
      <span>支持标准 Markdown（标题、列表、代码块、表格、引用）；请勿在文档中填写明文密码或密钥</span>
      <span class="md-editor-count">{{ modelValue.length }} / {{ maxLength }}</span>
    </div>
  </div>
</template>
