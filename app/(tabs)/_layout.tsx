import { Tabs } from 'expo-router';

export default function TabsLayout() {
  return (
    <Tabs screenOptions={{ tabBarActiveTintColor: '#4D148C', headerStyle: { backgroundColor: '#4D148C' }, headerTintColor: '#fff' }}>
      <Tabs.Screen name="scan" options={{ title: 'Scan', tabBarLabel: '1 · Scan' }} />
      <Tabs.Screen name="load" options={{ title: 'Load', tabBarLabel: '2 · Load' }} />
      <Tabs.Screen name="route" options={{ title: 'Route', tabBarLabel: '3 · Route' }} />
    </Tabs>
  );
}
