/**
 * P0 #2（源自 e2e-inc/e2e: packages/web/src/dialogs.ts）：
 * 原生浏览器弹窗硬失败守卫（DialogGuard · 零运行时依赖纯 TS）
 *
 * 工程纪律：
 *   - 已通过 expectDialog() 声明的原生 alert / confirm / prompt / beforeunload 按规则处理并留痕；
 *   - 未声明的意外原生弹窗立刻自动 dismiss() 防止页面死锁，并记为未处理异常，在 teardown 强制报错（INVALID_STATE），
 *     彻底杜绝静默吞弹窗假绿或页面永久卡死。
 */
import type { Dialog, Page } from '@playwright/test';

export interface ExpectedDialogRule {
  type?: 'alert' | 'confirm' | 'prompt' | 'beforeunload' | RegExp;
  messageRe?: RegExp;
  action?: 'accept' | 'dismiss';
  promptText?: string;
}

export interface RecordedDialogEvent {
  type: string;
  message: string;
  handled: boolean;
  actionTaken: 'accept' | 'dismiss';
  timestamp: string;
}

export class DialogGuard {
  private readonly page: Page;
  private readonly expectedQueue: ExpectedDialogRule[] = [];
  private readonly events: RecordedDialogEvent[] = [];
  private readonly listener: (dialog: Dialog) => void;
  private disposed = false;

  constructor(page: Page) {
    this.page = page;
    this.listener = (dialog: Dialog) => {
      void this.handleDialog(dialog);
    };
    if (typeof page.on === 'function') {
      page.on('dialog', this.listener);
    }
  }

  expectDialog(rule: ExpectedDialogRule = {}): void {
    this.expectedQueue.push(rule);
  }

  private async handleDialog(dialog: Dialog): Promise<void> {
    const type = typeof dialog.type === 'function' ? dialog.type() : 'alert';
    const message = typeof dialog.message === 'function' ? dialog.message() : '';
    const matchIdx = this.expectedQueue.findIndex((r) => {
      if (r.type) {
        if (r.type instanceof RegExp) {
          if (!r.type.test(type)) return false;
        } else if (r.type !== type) {
          return false;
        }
      }
      if (r.messageRe && !r.messageRe.test(message)) return false;
      return true;
    });

    if (matchIdx >= 0) {
      const rule = this.expectedQueue.splice(matchIdx, 1)[0];
      const action = rule.action ?? 'accept';
      if (action === 'accept') {
        await dialog.accept(rule.promptText).catch(() => {});
      } else {
        await dialog.dismiss().catch(() => {});
      }
      this.events.push({
        type,
        message,
        handled: true,
        actionTaken: action,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // 未注册的原生弹窗：立刻 dismiss 避免浏览器主线程死锁，并记为硬失败
    await dialog.dismiss().catch(() => {});
    this.events.push({
      type,
      message,
      handled: false,
      actionTaken: 'dismiss',
      timestamp: new Date().toISOString(),
    });
  }

  getEvents(): RecordedDialogEvent[] {
    return [...this.events];
  }

  getUnhandledDialogs(): RecordedDialogEvent[] {
    return this.events.filter((e) => !e.handled);
  }

  assertNoUnhandled(): void {
    const unhandled = this.getUnhandledDialogs();
    if (unhandled.length > 0) {
      const detail = unhandled.map((u) => `[${u.type}] "${u.message.slice(0, 120)}"`).join('; ');
      throw new Error(
        `[UNHANDLED_DIALOG / INVALID_STATE] 检测到 ${unhandled.length} 个未声明的原生浏览器弹窗并已强制关闭（禁止静默吞错）：${detail}`,
      );
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof this.page.off === 'function') {
      this.page.off('dialog', this.listener);
    }
  }
}
