import type { PillarTabId } from "../../../shared/contracts";

/* ============================================================================
 * Tab-Aware Initial Suggestion Chips (Divided into 2 Clear Groups):
 *   1. Hỏi số liệu (SSOT Data & Analytics Q&A)
 *   2. Tạo nhanh (Quick Draft Action Proposals)
 * ========================================================================== */

export interface ChatSuggestionChip {
  readonly label: string;
  readonly prompt: string;
}

export interface TabSuggestionGroups {
  readonly analytics: readonly ChatSuggestionChip[];
  readonly quickCreate: readonly ChatSuggestionChip[];
}

export const SUGGESTION_CHIPS_BY_TAB: Readonly<
  Record<PillarTabId, TabSuggestionGroups>
> = {
  routine: {
    analytics: [
      {
        label: "Nhịp sinh học & giấc ngủ tuần này",
        prompt:
          "Đánh giá nước uống, giấc ngủ và thời gian tập trung hôm nay của mình, gợi ý giờ ngủ phù hợp với lịch ngày mai.",
      },
      {
        label: "Kiểm tra lịch trùng 7 ngày tới",
        prompt:
          "Kiểm tra giúp mình xem 7 ngày tới có cặp lịch nào bị trùng giờ không và gợi ý giờ trống.",
      },
    ],
    quickCreate: [
      {
        label: "Ghi uống nước / tập luyện",
        prompt:
          "Ghi giúp mình vừa uống 500ml nước lọc và bật Pomodoro 25 phút để tập trung học.",
      },
      {
        label: "Xếp block tự học tối nay",
        prompt:
          "Tìm khung giờ trống tối nay và thêm ngay 1 khung giờ tự học 90 phút.",
      },
    ],
  },
  schedule: {
    analytics: [
      {
        label: "Tìm khe trống 14 ngày tới",
        prompt:
          "Liệt kê các khe giờ trống đẹp nhất trong 7 ngày tới không trùng lịch học đại học và dạy thêm.",
      },
      {
        label: "Rà soát xung đột lịch",
        prompt:
          "Mình có lịch nào đang bị trùng giờ không? Nếu có hãy đề xuất dời sang khung giờ trống.",
      },
    ],
    quickCreate: [
      {
        label: "Thêm / Sửa / Dời lịch nhanh",
        prompt:
          "Thêm giúp mình 1 khung giờ tự học 90 phút vào khe trống đẹp nhất ngày mai.",
      },
      {
        label: "Dọn dẹp lịch trùng",
        prompt:
          "Kiểm tra xem có lịch nào bị trùng hoặc thừa không và dời sang khung giờ trống giúp mình.",
      },
    ],
  },
  academics: {
    analytics: [
      {
        label: "Kiểm tra Absence Guard cấm thi",
        prompt:
          "Rà soát các môn học đang sát ngưỡng cấm thi và mình còn được nghỉ bao nhiêu buổi mỗi môn?",
      },
      {
        label: "Deadline & kỳ thi sắp tới",
        prompt:
          "Liệt kê các deadline đồ án và kỳ thi sắp đến hạn kèm tiến độ subtasks hiện tại.",
      },
    ],
    quickCreate: [
      {
        label: "Nhập / Sửa thời khóa biểu",
        prompt:
          "Mình muốn nhập hoặc cập nhật thời khóa biểu đại học chính thức, bạn sẵn sàng nhận danh sách môn hoặc ảnh TKB nhé.",
      },
      {
        label: "Tạo deadline & cập nhật GPA",
        prompt:
          "Thêm 1 deadline bài tập lớn cho môn học gần nhất kèm 4 bước subtasks cụ thể giúp mình.",
      },
    ],
  },
  codelab: {
    analytics: [
      {
        label: "Flashcards đến hạn ôn tập",
        prompt:
          "Thống kê số lượng flashcards Code Lab đang đến hạn ôn theo từng chủ đề và tiến độ skill tracks.",
      },
      {
        label: "Tài liệu đọc sau còn tồn",
        prompt:
          "Liệt kê các tài liệu readingLinks chưa đọc gần đây và gợi ý 1 block 45 phút để đọc.",
      },
    ],
    quickCreate: [
      {
        label: "Lưu Snippet sửa lỗi nhanh",
        prompt:
          "Tạo 1 bản nháp snippet TypeScript về cách chống race-condition bằng AbortController.",
      },
      {
        label: "Xếp block luyện DSA 60p",
        prompt:
          "Tìm khe trống gần nhất để tạo 1 khung giờ code 60 phút luyện tập DSA.",
      },
    ],
  },
  tutoring: {
    analytics: [
      {
        label: "Doanh thu & lớp đến kỳ học phí",
        prompt:
          "Tổng hợp doanh thu thực thu tháng này, tổng học phí chờ thu và các lớp đã/sắp đến chu kỳ thu phí.",
      },
      {
        label: "Ca dạy tuần này & lịch chờ bù",
        prompt:
          "Cho mình xem lịch dạy thêm sắp tới và các ca đang ở trạng thái chờ dạy bù (makeup_pending).",
      },
    ],
    quickCreate: [
      {
        label: "Tạo lớp / Xếp lịch dạy bù",
        prompt:
          "Tìm khe trống không trùng TKB đại học để xếp lịch dạy bù cho ca đang chờ bù giúp mình.",
      },
      {
        label: "Soạn tin nhắc học phí Zalo",
        prompt:
          "Soạn giúp mình mẫu tin nhắn lịch sự gửi phụ huynh nhắc học phí cho các lớp đang đến kỳ thanh toán.",
      },
    ],
  },
};

export function getSuggestionChipsForTab(tab: PillarTabId): TabSuggestionGroups {
  return SUGGESTION_CHIPS_BY_TAB[tab] ?? SUGGESTION_CHIPS_BY_TAB.routine;
}
