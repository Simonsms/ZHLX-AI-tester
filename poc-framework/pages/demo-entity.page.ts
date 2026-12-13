/**
 * 极简业务 Page Object 样板（DemoEntityPage）
 *
 * 演示如何基于 BaseMicroPage 在不到 50 行代码内完成一个微前端业务模块的“列表查询 + 新增草稿保存”封装，
 * 所有路由、子应用名、字段标签与接口特征均支持通过环境变量覆写，便于直接切换到任意被测系统现场验证。
 */
import type { Page } from '@playwright/test';
import { safeDataName } from '../../reusable-kit/src/utils.mjs';
import { MicroAppDriver } from '../core/micro-app-driver.ts';
import { ElementPlusAdapter } from '../components/element-plus.ts';
import { BaseMicroPage, type SaveDraftResult, type SearchListResult } from './base-micro-page.ts';

export interface DemoEntityConfig {
  subAppName: string;
  listRoute: string;
  listApiPattern: RegExp;
  saveApiPattern: RegExp;
  selectLabel: string;
  codeLabel: string;
  nameLabel: string;
}

export function loadDemoEntityConfig(): DemoEntityConfig {
  return {
    subAppName: process.env.POC_SUBAPP_NAME || '',
    listRoute: process.env.POC_LIST_ROUTE || process.env.APP_LIST_ROUTE || '/app/demo/resource/list',
    listApiPattern: new RegExp(process.env.POC_LIST_API_RE || '/api/.*/page', 'i'),
    saveApiPattern: new RegExp(process.env.POC_SAVE_API_RE || '/api/.*(save|draft|add|create|resource)', 'i'),
    selectLabel: process.env.POC_SELECT_LABEL || '所属组织',
    codeLabel: process.env.POC_CODE_LABEL || '资源编号',
    nameLabel: process.env.POC_NAME_LABEL || '资源名称',
  };
}

export class DemoEntityPage extends BaseMicroPage {
  public readonly cfg: DemoEntityConfig;

  constructor(page: Page, driver: MicroAppDriver, ep: ElementPlusAdapter, cfg?: Partial<DemoEntityConfig>) {
    const merged: DemoEntityConfig = { ...loadDemoEntityConfig(), ...(cfg || {}) };
    super(page, driver, ep, {
      subAppName: merged.subAppName || undefined,
      subAppIframeSelector: process.env.POC_IFRAME_SELECTOR || undefined,
    });
    this.cfg = merged;
  }

  /** 打开列表页并执行筛选查询（强等列表 API，杜绝 NO_API 假绿） */
  async openAndQuery(filters: Record<string, string> = {}): Promise<SearchListResult> {
    const scope = await this.open(this.cfg.listRoute);
    return this.searchList(scope, filters, this.cfg.listApiPattern);
  }

  /** 打开新增表单 → 选只读下拉 → 填 AUTO_WB_ 唯一编码/名称 → 仅暂存/保存 */
  async createDraftEntity(opts: { selectOptionText?: string; prefix?: string } = {}): Promise<{
    code: string;
    saveResult: SaveDraftResult;
  }> {
    const code = safeDataName(opts.prefix || 'AUTO_WB');
    const listScope = await this.open(this.cfg.listRoute);
    await this.clickButton(listScope, '新增');

    const formScope = await this.resolveScope();
    if (this.cfg.selectLabel) {
      await this.select(formScope, this.cfg.selectLabel, opts.selectOptionText || '');
    }
    await this.fill(formScope, this.cfg.codeLabel, code);
    await this.fill(formScope, this.cfg.nameLabel, code);

    const saveResult = await this.saveDraft(formScope, this.cfg.saveApiPattern, {
      checkFieldLabel: this.cfg.nameLabel,
    });
    return { code, saveResult };
  }
}
