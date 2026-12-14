<template>
  <div class="ticket-detail">
    <a-result
      v-if="notFound"
      status="404"
      title="Ticket Not Found or Access Denied"
      sub-title="This ticket may be outside your authorized scope or the ticket ID is invalid."
      data-testid="ticket-not-found"
    >
      <template #extra>
        <a-button type="primary" @click="goBack">Back</a-button>
      </template>
    </a-result>

    <template v-else>
      <a-alert
        v-if="pollPaused"
        class="mb-3"
        type="warning"
        show-icon
        message="Auto-Refresh Paused"
        description="Stopped automatic status polling after repeated network failures. Check service connectivity and refresh manually."
        data-testid="poll-paused"
      >
        <template #action>
          <a-button size="small" type="primary" :loading="loading" @click="manualRefresh">Refresh Now</a-button>
        </template>
      </a-alert>

      <a-card :bordered="false" :loading="!detail && loading">
        <template v-if="detail">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-3">
              <span class="text-lg font-semibold">Ticket #{{ ticket!.id }}</span>
              <TicketStatusTag :status="ticket!.status" data-testid="ticket-status" />
              <span v-if="ticket!.currentRound" class="text-gray-500">Round {{ ticket!.currentRound }} / {{ ticket!.roundLimit }}</span>
              <WorkerStatusBadge :provisioning="ticket!.status === 'PROVISIONING'" />
            </div>
            <a-space wrap>
              <a-button
                v-for="action in detailActions"
                :key="action"
                :type="action === 'APPROVE' || action === 'RETRY' ? 'primary' : 'default'"
                :danger="action === 'REJECT' || action === 'WITHDRAW'"
                :disabled="actions.isPending(ticket!.id)"
                :data-testid="`action-${action.toLowerCase()}`"
                @click="actions.runAction(action, ticket!)"
              >
                {{ ACTION_LABELS[action] }}
              </a-button>
              <a-button :loading="loading" data-testid="refresh" @click="manualRefresh">
                <Icon icon="ant-design:reload-outlined" /> Refresh
              </a-button>
            </a-space>
          </div>
          <div class="mt-1 text-xs text-gray-400">
            {{ pollHint }}
          </div>

          <a-alert
            v-if="ticket!.status === 'PROVISION_FAILED'"
            class="mt-3"
            type="error"
            show-icon
            :message="`Provisioning Failed: ${ticket!.lastErrorCode ?? 'UNKNOWN_ERROR'}`"
            :description="failureDescription"
            data-testid="failure-reason"
          />
          <a-alert
            v-else-if="ticket!.status === 'PROVISIONING' && ticket!.lastErrorCode"
            class="mt-3"
            type="warning"
            show-icon
            :message="`Previous Attempt Failed: ${ticket!.lastErrorCode}`"
            :description="`${ticket!.lastErrorMessage ?? ''} (automatic retry scheduled)`"
          />
        </template>
      </a-card>

      <template v-if="detail">
        <a-row :gutter="[12, 12]" class="mt-3">
          <a-col :xs="24" :xl="14">
            <a-card title="Request Details" :bordered="false" size="small">
              <a-descriptions :column="{ xs: 1, sm: 2 }" size="small">
                <a-descriptions-item label="Requester">{{ ticket!.applicantName }}</a-descriptions-item>
                <a-descriptions-item label="Department">{{ ticket!.applicantDeptName }}</a-descriptions-item>
                <a-descriptions-item label="Instance Size">{{ specLabel(ticket!.spec) }}</a-descriptions-item>
                <a-descriptions-item label="OS Image">{{ osImageLabel(ticket!.osImage) }}</a-descriptions-item>
                <a-descriptions-item label="Duration">{{ ticket!.durationDays }} days</a-descriptions-item>
                <a-descriptions-item label="Submitted At">{{ formatTimeOrDash(ticket!.submittedAt) }}</a-descriptions-item>
                <a-descriptions-item label="Purpose" :span="2">
                  <span class="whitespace-pre-wrap break-all">{{ ticket!.purpose }}</span>
                </a-descriptions-item>
              </a-descriptions>
            </a-card>
          </a-col>
          <a-col :xs="24" :xl="10">
            <a-card title="Instance Details" :bordered="false" size="small" class="mb-3">
              <a-descriptions v-if="ticket!.instanceId" :column="1" size="small">
                <a-descriptions-item label="Instance ID">
                  <span data-testid="instance-id">{{ ticket!.instanceId }}</span>
                </a-descriptions-item>
                <a-descriptions-item label="Private IP">{{ ticket!.instanceIp }}</a-descriptions-item>
                <a-descriptions-item label="Provisioned At">{{ formatTimeOrDash(ticket!.finishedAt) }}</a-descriptions-item>
                <a-descriptions-item v-if="ticket!.expiresAt" label="Expires At">
                  <span data-testid="expires-at">{{ expiryLabel }}</span>
                </a-descriptions-item>
              </a-descriptions>
              <a-empty v-else :image="simpleImage" description="Not provisioned yet" />
            </a-card>
            <a-card title="Approval Record" :bordered="false" size="small">
              <a-descriptions v-if="detail.approval" :column="1" size="small">
                <a-descriptions-item label="Approver">{{ detail.approval.approverName }}</a-descriptions-item>
                <a-descriptions-item label="Decision">
                  <a-tag :color="detail.approval.decision === 'APPROVED' ? 'success' : 'error'" class="!mr-0">
                    {{ detail.approval.decision === 'APPROVED' ? 'Approved' : 'Rejected' }}
                  </a-tag>
                </a-descriptions-item>
                <a-descriptions-item label="Comment">{{ detail.approval.comment || 'None' }}</a-descriptions-item>
                <a-descriptions-item label="Decided At">{{ formatTimeOrDash(detail.approval.createdAt) }}</a-descriptions-item>
              </a-descriptions>
              <a-empty v-else :image="simpleImage" description="Pending manager review" />
            </a-card>
          </a-col>
        </a-row>

        <a-card title="Execution Rounds & Attempts" :bordered="false" size="small" class="mt-3">
          <ExecutionRounds :executions="detail.executions" />
        </a-card>

        <a-card title="Audit Event Timeline" :bordered="false" size="small" class="mt-3">
          <TicketTimeline :events="detail.events" />
        </a-card>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
  import { computed, onBeforeUnmount, ref, watch } from 'vue';
  import { Empty } from 'ant-design-vue';
  import { useRoute, useRouter } from 'vue-router';
  import ExecutionRounds from '../components/ExecutionRounds.vue';
  import TicketStatusTag from '../components/TicketStatusTag.vue';
  import TicketTimeline from '../components/TicketTimeline.vue';
  import WorkerStatusBadge from '../components/WorkerStatusBadge.vue';
  import {
    ACTION_LABELS,
    ACTION_PERMS,
    DEFAULT_EXPIRY_WARNING_DAYS,
    expiryOf,
    expiryText,
    failureDescriptionOf,
    formatTimeOrDash,
    osImageLabel,
    POLL_ERROR_RETRY_LIMIT,
    pollBackoffMs,
    pollIntervalOf,
    specLabel,
    visibleActions,
  } from '../components/constants';
  import { useTicketActions } from '../components/useTicketActions';
  import { ticketDetail, type TicketDetail } from '@/api/resource-ticket';
  import { Icon } from '@/components/basic/icon';
  import { hasPermission } from '@/permission';

  defineOptions({ name: 'ResourceTicketDetail' });

  const route = useRoute();
  const router = useRouter();
  const simpleImage = Empty.PRESENTED_IMAGE_SIMPLE;

  const detail = ref<TicketDetail>();
  const loading = ref(false);
  const notFound = ref(false);
  const pollPaused = ref(false);
  const failures = ref(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const ticketId = computed(() => {
    const raw = Array.isArray(route.query.id) ? route.query.id[0] : route.query.id;
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
  });

  const ticket = computed(() => detail.value?.ticket);

  const actions = useTicketActions({
    onChanged: () => refresh(),
    onNotFound: () => {
      notFound.value = true;
      stopPolling();
    },
  });

  const detailActions = computed(() =>
    ticket.value
      ? visibleActions(ticket.value.allowedActions, 'detail').filter((action) =>
          hasPermission(ACTION_PERMS[action]),
        )
      : [],
  );

  const pollHint = computed(() => {
    if (!ticket.value) return '';
    if (pollPaused.value) return 'Auto-refresh paused';
    const interval = pollIntervalOf(ticket.value);
    return interval ? `Auto-refreshing every ${interval / 1000}s` : 'Terminal state reached — auto-refresh stopped';
  });

  const failureDescription = computed(() => (ticket.value ? failureDescriptionOf(ticket.value) : ''));
  const expiryLabel = computed(() => {
    const expiresAt = ticket.value?.expiresAt;
    const remaining = expiryText(expiryOf(expiresAt, Date.now(), DEFAULT_EXPIRY_WARNING_DAYS));
    return `${formatTimeOrDash(expiresAt)} (${remaining})`;
  });

  function stopPolling() {
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  function schedule(delayMs: number | null) {
    stopPolling();
    if (disposed || delayMs === null || notFound.value || pollPaused.value) return;
    timer = setTimeout(() => refresh(), delayMs);
  }

  /** 请求序号：手动刷新、操作后刷新与轮询可能并发，只采纳最后发起的那次请求，丢弃先发后到的旧响应 */
  let requestSeq = 0;
  const inFlightControllers = new Set<AbortController>();

  function abortInFlight() {
    for (const ac of inFlightControllers) {
      ac.abort();
    }
    inFlightControllers.clear();
  }

  /** 读取详情并按状态安排下一次轮询（KTD13）；瞬时错误退避重试 3 次后暂停 */
  async function refresh() {
    if (disposed) return;
    const seq = ++requestSeq;
    const currentController = new AbortController();
    inFlightControllers.add(currentController);
    const id = ticketId.value;
    if (id === null) {
      inFlightControllers.delete(currentController);
      notFound.value = true;
      if (!disposed) loading.value = false;
      return;
    }
    stopPolling();
    loading.value = true;
    const isStale = () =>
      disposed || seq !== requestSeq || currentController.signal.aborted || id !== ticketId.value;
    try {
      const data = await ticketDetail(id, { signal: currentController.signal });
      if (isStale()) return;
      detail.value = data;
      failures.value = 0;
      pollPaused.value = false;
      schedule(pollIntervalOf(data.ticket));
    } catch (error: any) {
      if (isStale()) return;
      if (Number(error?.code) === 2001) {
        notFound.value = true;
        return;
      }
      failures.value += 1;
      if (failures.value >= POLL_ERROR_RETRY_LIMIT) pollPaused.value = true;
      else schedule(pollBackoffMs(failures.value));
    } finally {
      inFlightControllers.delete(currentController);
      if (!disposed && seq === requestSeq) loading.value = false;
    }
  }

  function manualRefresh() {
    failures.value = 0;
    pollPaused.value = false;
    refresh();
  }

  function goBack() {
    if (window.history.length > 1) router.back();
    else router.push('/resource-ticket/my');
  }

  watch(
    ticketId,
    () => {
      abortInFlight();
      detail.value = undefined;
      notFound.value = false;
      manualRefresh();
    },
    { immediate: true },
  );

  onBeforeUnmount(() => {
    disposed = true;
    stopPolling();
    abortInFlight();
  });
</script>
