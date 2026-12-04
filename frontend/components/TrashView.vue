<script setup>

import { computed, ref, onMounted, useTemplateRef } from 'vue';
import { Button, InputDialog, ListItem, ProgressBar, useChangeBroadcast, useNotify } from '@cloudron/pankow';
import EmptyState from './EmptyState.vue';
import TrashModel from '../models/TrashModel.js';

const props = defineProps({
  expungeDays: {
    type: Number,
    default: 30,
  },
});

const emit = defineEmits(['trash-changed']);

const { notify } = useNotify();
const changes = useChangeBroadcast('cubby-changes', 'cubby');
const confirmDialog = useTemplateRef('confirmDialog');

const entries = ref([]);
const busy = ref(true);
const working = ref(false);

const expiryHint = computed(() => props.expungeDays > 0
  ? `Items are permanently deleted after ${props.expungeDays} ${props.expungeDays === 1 ? 'day' : 'days'}.`
  : 'Items stay in Trash until you delete them.');

function formatDate(value) {
  return new Date(value).toLocaleString();
}

function entryActions(entry) {
  return [
    {
      label: 'Delete permanently',
      icon: 'fa-solid fa-trash-can',
      action: () => onDelete(entry),
      quickAction: true,
    },
    {
      label: 'Restore',
      icon: 'fa-solid fa-rotate-left',
      action: () => onRestore(entry),
      quickAction: true,
    },
  ];
}

function announce(entry) {
  if (!entry) return;

  const groupfolder = entry.owner?.startsWith('groupfolder-');
  const folderPath = entry.filePath.slice(0, entry.filePath.lastIndexOf('/')) || '/';

  if (groupfolder) changes.announce([`/groupfolders/${entry.owner.slice('groupfolder-'.length)}${folderPath}`]);
  else changes.announce([`/home${folderPath}`]);
}

async function load() {
  busy.value = true;
  try {
    entries.value = await TrashModel.list();
  } catch (error) {
    console.error('Failed to load Trash.', error);
    notify({ text: 'Failed to load Trash.', type: 'danger' });
  }
  busy.value = false;
  emit('trash-changed', entries.value.length);
}

async function onRestore(entry) {
  if (working.value) return;
  working.value = true;

  try {
    await TrashModel.restore(entry.id);
    announce(entry);
    await load();
  } catch (error) {
    const conflict = error?.cause?.status === 409;
    notify({
      text: conflict ? `Cannot restore "${entry.name}". An item with this name already exists.` : `Failed to restore "${entry.name}".`,
      type: 'danger'
    });
  }

  working.value = false;
}

async function onDelete(entry) {
  if (working.value) return;

  const yes = await confirmDialog.value.confirm({
    message: `Permanently delete "${entry.name}"? This cannot be undone.`,
    confirmStyle: 'danger',
    confirmLabel: 'Delete',
    rejectLabel: 'Cancel',
    rejectStyle: 'secondary',
  });
  if (!yes) return;

  working.value = true;
  try {
    await TrashModel.remove(entry.id);
    await load();
  } catch (error) {
    console.error('Failed to permanently delete item.', error);
    notify({ text: `Failed to delete "${entry.name}".`, type: 'danger' });
  }
  working.value = false;
}

async function onEmpty() {
  if (working.value) return;

  const hasGroupItems = entries.value.some((entry) => entry.owner?.startsWith('groupfolder-'));
  const message = hasGroupItems
    ? 'Permanently delete everything in Trash? This includes items from group folders you can edit. This cannot be undone.'
    : 'Permanently delete everything in Trash? This cannot be undone.';

  const yes = await confirmDialog.value.confirm({
    message,
    confirmStyle: 'danger',
    confirmLabel: 'Empty Trash',
    rejectLabel: 'Cancel',
    rejectStyle: 'secondary',
  });
  if (!yes) return;

  working.value = true;
  try {
    await TrashModel.empty();
    await load();
  } catch (error) {
    console.error('Failed to empty Trash.', error);
    notify({ text: 'Failed to empty Trash.', type: 'danger' });
  }
  working.value = false;
}

onMounted(load);

defineExpose({
  reload: load,
});

</script>

<template>
  <div class="trash-container">
    <div class="trash-scroll">
      <div class="trash-content">
        <h1 class="trash-page-header">Trash</h1>

        <div class="trash-toolbar">
          <p class="trash-hint">{{ expiryHint }}</p>
          <Button v-if="entries.length" danger outline icon="fa-solid fa-trash-can" :disabled="working" @click="onEmpty">Empty Trash</Button>
        </div>

        <ProgressBar v-if="busy" mode="indeterminate" :show-label="false" :slim="true" :show-track="false" />

        <div v-else-if="entries.length" class="trash-list">
          <ListItem v-for="entry in entries" :key="entry.id" :actions="entryActions(entry)">
            <template #left>
              <img class="trash-icon" :src="entry.previewUrl" alt="" />
            </template>
            <template #label>
              {{ entry.name }}
            </template>
            <template #subtext>
              <div class="trash-subtext">{{ entry.location }} · {{ entry.filePath }}</div>
              <div class="trash-subtext">
                Deleted {{ formatDate(entry.deletedAt) }}<template v-if="entry.deletedBy"> by {{ entry.deletedBy }}</template>
              </div>
            </template>
          </ListItem>
        </div>

        <EmptyState v-else icon="fa-solid fa-trash-can" title="Trash is empty" />
      </div>
    </div>

    <InputDialog ref="confirmDialog" />
  </div>
</template>

<style scoped>

.trash-container {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  height: 100%;
  flex-grow: 1;
  min-height: 0;
}

.trash-scroll {
  overflow: auto;
  flex-grow: 1;
}

.trash-content {
  max-width: 900px;
  width: 100%;
  margin: 0 auto;
  padding: 0 15px 30px;
  box-sizing: border-box;
}

.trash-page-header {
  margin-top: 18px;
  margin-bottom: 18px;
  font-size: 20px;
  font-weight: var(--pankow-font-weight-bold);
}

.trash-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}

.trash-hint {
  margin: 0;
  flex-grow: 1;
  color: var(--pankow-color-text-secondary);
}

.trash-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.trash-icon {
  width: 35px;
  height: 35px;
  flex-shrink: 0;
  object-fit: cover;
}

.trash-subtext {
  font-size: 13px;
  color: var(--pankow-color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

</style>
