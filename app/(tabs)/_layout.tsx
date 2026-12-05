import { NativeTabs } from 'expo-router/native-tabs';

// The platform's own tab bar: system materials, transitions and accessibility for free.
export default function TabsLayout() {
  return (
    <NativeTabs>
      <NativeTabs.Trigger name="scan">
        <NativeTabs.Trigger.Icon sf="text.viewfinder" />
        <NativeTabs.Trigger.Label>Scan</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="load">
        <NativeTabs.Trigger.Icon sf={{ default: 'shippingbox', selected: 'shippingbox.fill' }} />
        <NativeTabs.Trigger.Label>Load</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="route">
        <NativeTabs.Trigger.Icon sf={{ default: 'car', selected: 'car.fill' }} />
        <NativeTabs.Trigger.Label>Drive</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
