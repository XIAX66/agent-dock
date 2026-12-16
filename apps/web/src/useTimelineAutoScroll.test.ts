import { describe, expect, it } from 'vitest';
import { decideScrollAction } from './scroll-decision';
import { canResumeFollowingAfterNavPause, isNearScrollBottom, shouldPinOnResize } from './useTimelineAutoScroll';

const metrics = (scrollTop: number, scrollHeight = 3_000, clientHeight = 400) => ({ scrollHeight, scrollTop, clientHeight });
const atBottom = metrics(2_600);
const readingHistory = metrics(800);

describe('timeline auto-scroll', () => {
  it('follows while the viewport is at or near the latest content', () => {
    expect(isNearScrollBottom({ scrollHeight: 1_000, scrollTop: 600, clientHeight: 400 })).toBe(true);
    expect(isNearScrollBottom({ scrollHeight: 1_000, scrollTop: 540, clientHeight: 400 })).toBe(true);
  });

  it('stops following after the user scrolls far enough into history', () => {
    expect(isNearScrollBottom({ scrollHeight: 1_000, scrollTop: 500, clientHeight: 400 })).toBe(false);
  });

  it('stays following after a block collapses a little above the fold (content height shrinks, delta stays small)', () => {
    // 折叠前：正处于最底部，跟随中。
    expect(isNearScrollBottom({ scrollHeight: 3_000, scrollTop: 2_600, clientHeight: 400 })).toBe(true);
    // 折叠后：上面某块收起来，内容整体变矮，浏览器把 scrollTop 钳到新底部附近，
    // 与底部差距仍小 → 不应被判定为「用户主动翻走」。
    expect(isNearScrollBottom({ scrollHeight: 2_540, scrollTop: 2_140, clientHeight: 400 })).toBe(true);
  });

  it('still stops following when a collapse leaves a genuinely large gap to the bottom', () => {
    // 用户在中上部阅读历史时其上一块又折叠，离底部仍有很大距离 → 保持不跟随。
    expect(isNearScrollBottom({ scrollHeight: 2_540, scrollTop: 1_000, clientHeight: 400 })).toBe(false);
  });

  it('pins inside the resize callback while following, so content growth is painted at the bottom', () => {
    expect(shouldPinOnResize(true, 0, 0, 1_000, atBottom)).toBe(true);
    // 慢一帧也不影响：内容一次长高后仍在底部附近，layoutDriven 直接钉底。
    expect(shouldPinOnResize(true, 0, 0, 1_000, metrics(2_400))).toBe(true);
  });

  it('never yanks history readers: no pin when released or when scrolling up', () => {
    expect(shouldPinOnResize(false, 0, 0, 1_000, readingHistory)).toBe(false);
    expect(shouldPinOnResize(true, 950, 950, 1_000, readingHistory)).toBe(false);
    // 用户正在向下滚且仍在底部：继续钉底，流式输出不中断。
    expect(shouldPinOnResize(true, 950, 0, 1_000, atBottom)).toBe(true);
  });

  it('keeps historical turn pinned after nav jump at 20px and 33px bottom gaps even as new reply grows', () => {
    for (const initialGap of [20, 33]) {
      const clientHeight = 400;
      const initialScrollHeight = 3_000;
      const targetScrollTop = initialScrollHeight - clientHeight - initialGap;
      const navPausedAt = 1_000;

      // 1. 跳转当帧产生 scroll，无用户滚动输入 -> 不得恢复跟随
      const allowOnJumpScroll = canResumeFollowingAfterNavPause({
        navPausedAt,
        lastUserInputAt: 0,
        layoutDriven: false,
        userInteracting: false,
        userScrollUp: false
      });
      expect(allowOnJumpScroll).toBe(false);
      expect(
        decideScrollAction({
          layoutDriven: false,
          following: false,
          userInteracting: false,
          userScrollUp: false,
          allowAutoResume: allowOnJumpScroll,
          metrics: { scrollHeight: initialScrollHeight, scrollTop: targetScrollTop, clientHeight }
        })
      ).toBe('hold');

      // 2. 随后追加一段回复使内容增高（ResizeObserver 触发 layoutDriven）-> 不钉底也不恢复跟随，scrollTop 停留在历史轮次
      const grownScrollHeight = initialScrollHeight + 240;
      expect(
        shouldPinOnResize(false, 0, 0, 1_500, {
          scrollHeight: grownScrollHeight,
          scrollTop: targetScrollTop,
          clientHeight
        })
      ).toBe(false);
      const allowOnGrowth = canResumeFollowingAfterNavPause({
        navPausedAt,
        lastUserInputAt: 0,
        layoutDriven: true,
        userInteracting: false,
        userScrollUp: false
      });
      expect(allowOnGrowth).toBe(false);
      expect(
        decideScrollAction({
          layoutDriven: true,
          following: false,
          userInteracting: false,
          userScrollUp: false,
          allowAutoResume: allowOnGrowth,
          metrics: { scrollHeight: grownScrollHeight, scrollTop: targetScrollTop, clientHeight }
        })
      ).toBe('hold');

      // 3. 用户在跳转后主动滚回底部（lastUserInputAt > navPausedAt）-> 允许恢复跟随
      const allowOnUserScrollBack = canResumeFollowingAfterNavPause({
        navPausedAt,
        lastUserInputAt: 2_000,
        layoutDriven: false,
        userInteracting: true,
        userScrollUp: false
      });
      expect(allowOnUserScrollBack).toBe(true);
      expect(
        decideScrollAction({
          layoutDriven: false,
          following: false,
          userInteracting: true,
          userScrollUp: false,
          allowAutoResume: allowOnUserScrollBack,
          metrics: {
            scrollHeight: grownScrollHeight,
            scrollTop: grownScrollHeight - clientHeight - 10,
            clientHeight
          }
        })
      ).toBe('resume');
    }
  });
});

