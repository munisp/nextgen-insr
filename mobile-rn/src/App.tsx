/**
 * InsurePortal Nigerian Remittance — React Native App Entry
 * Full navigation setup with all 40 screens registered.
 *
 * 2026-09-19 (P-wave perf):
 *  - Screens are registered lazily via `getComponent` so each screen module
 *    (and its dependency tree) is evaluated on first navigation instead of
 *    during cold start. Previously ~40 screens + deps were imported eagerly
 *    at module load, dominating JS parse/exec time on mid-range devices.
 *  - PERF-BLOCKER: some routes referenced below import screens that DO
 *    NOT EXIST in mobile-rn/src/screens. Any reference to a missing module —
 *    even a lazy require — fails the Metro bundle, so those routes are NOT
 *    registered. Only screens that exist on disk are registered below.
 *
 * 2026-12-06 (W53 tranche 1): OnboardingScreen, LoginScreen, RegisterScreen,
 *  DashboardScreen and WalletScreen now EXIST and are registered; the app
 *  boots Onboarding -> Login/Register -> Dashboard instead of the honest
 *  MissingModuleScreen placeholder.
 *
 * 2026-12-06 (W54 tranche 2): ProfileScreen, NotificationsScreen,
 *  HelpScreen, SupportScreen, TransactionsScreen and
 *  TransactionDetailScreen now EXIST and are registered.
 *
 * 2026-12-06 (W55 tranche 3): the final 14 screens now EXIST and are
 *  registered (ReceiveMoney, ExchangeRates, RateCalculator, Beneficiaries,
 *  BeneficiaryList, BeneficiaryManagement, Cards, KYC, AgentPerformance,
 *  CustomerWallet, NotificationPreferences, MultiCurrency,
 *  ComplianceScheduling, AuditExport). ALL 25 originally-missing screens
 *  are restored — the PERF-BLOCKER is closed. MissingModuleScreen remains
 *  registered only as the Boot fallback route.
 *
 * 2026-12-06 (W53): routes are added only when the screen file exists on
 * disk. Tranche 1 (auth + home) registered below; the 20 still-missing
 * screens stay unregistered until implemented.
 */
import React, { useEffect, useState } from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { createStackNavigator } from '@react-navigation/stack';
import { ActivityIndicator, View, Text, StatusBar } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

// ── Type definitions ──────────────────────────────────────────────────────────
// (Routes for not-yet-implemented screens are kept as types only — types are
// erased at compile time and cost nothing at runtime.)
export type RootStackParamList = {
  Onboarding: undefined;
  Login: undefined;
  Register: undefined;
  PinSetup: { isReset?: boolean };
  BiometricSetup: undefined;
  BiometricAuth: { onSuccess: () => void };
  Dashboard: undefined;
  Wallet: undefined;
  Transactions: undefined;
  TransactionHistory: undefined;
  TransactionDetail: { transactionId: string };
  TransactionDetails: { transactionId: string };
  TransferTracking: { transactionId: string };
  Profile: undefined;
  Settings: undefined;
  Notifications: undefined;
  Help: undefined;
  Support: undefined;
  SendMoney: { beneficiaryId?: string };
  ReceiveMoney: undefined;
  QRCodeScanner: { onScan?: (data: string) => void };
  ExchangeRates: undefined;
  RateCalculator: undefined;
  RateLock: { fromCurrency: string; toCurrency: string; amount: number };
  PaymentMethods: undefined;
  PaymentRetry: { transactionId: string };
  Beneficiaries: undefined;
  BeneficiaryList: undefined;
  BeneficiaryManagement: undefined;
  AddBeneficiary: undefined;
  Cards: undefined;
  VirtualCard: { cardId?: string };
  SavingsGoals: undefined;
  RecurringPayments: undefined;
  ReferralProgram: undefined;
  KYC: undefined;
  KYCVerification: { documentType: string };
  SecuritySettings: undefined;
  AgentPerformance: undefined;
  CustomerWallet: undefined;
  NotificationPreferences: undefined;
  MultiCurrency: undefined;
  ComplianceScheduling: undefined;
  AuditExport: undefined;
  Boot: undefined;
};

const Stack = createStackNavigator<RootStackParamList>();

const AUTH_TOKEN_KEY = 'jwt_token';

// ── Loading screen ────────────────────────────────────────────────────────────
function SplashScreen() {
  return (
    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#0f172a' }}>
      <ActivityIndicator size="large" color="#3b82f6" />
    </View>
  );
}

// ── Honest placeholder for still-missing modules ────────────────────────────
// Kept as the Boot fallback route; the 20 not-yet-implemented screens (see
// the W53 note above) must land before this app can ship complete.
function MissingModuleScreen() {
  return (
    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#0f172a', padding: 32 }}>
      <Text style={{ color: '#f8fafc', fontSize: 18, fontWeight: '600', textAlign: 'center', marginBottom: 12 }}>
        InsurePortal Remittance
      </Text>
      <Text style={{ color: '#94a3b8', fontSize: 14, textAlign: 'center' }}>
        This build is incomplete: some modules are still missing from the
        repository. Please restore those screens before shipping.
      </Text>
    </View>
  );
}

// ── Root navigator ────────────────────────────────────────────────────────────
export default function App() {
  const [isLoading, setIsLoading] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);

  useEffect(() => {
    checkAuth();
  }, []);

  const checkAuth = async () => {
    try {
      const token = await AsyncStorage.getItem(AUTH_TOKEN_KEY);
      setIsAuthenticated(!!token);
    } catch {
      setIsAuthenticated(false);
    } finally {
      setIsLoading(false);
    }
  };

  if (isLoading) return <SplashScreen />;

  // 2026-12-06 (W53): auth + home flow restored — authenticated users land
  // on Dashboard, new users on Onboarding.
  return (
    <NavigationContainer>
      <StatusBar barStyle="light-content" backgroundColor="#0f172a" />
      <Stack.Navigator
        initialRouteName={isAuthenticated ? 'Dashboard' : 'Onboarding'}
        screenOptions={{
          headerStyle: { backgroundColor: '#0f172a' },
          headerTintColor: '#f8fafc',
          headerTitleStyle: { fontWeight: '600' },
          cardStyle: { backgroundColor: '#0f172a' },
        }}
      >
        <Stack.Screen name="Boot" component={MissingModuleScreen} options={{ headerShown: false }} />

        {/* ── W53 tranche 1: auth + home flow (files exist on disk) ── */}
        <Stack.Screen name="Onboarding" getComponent={() => require('./screens/OnboardingScreen').default} options={{ headerShown: false }} />
        <Stack.Screen name="Login" getComponent={() => require('./screens/LoginScreen').default} options={{ headerShown: false }} />
        <Stack.Screen name="Register" getComponent={() => require('./screens/RegisterScreen').default} options={{ title: 'Register' }} />
        <Stack.Screen name="Dashboard" getComponent={() => require('./screens/DashboardScreen').default} options={{ title: 'Home' }} />
        <Stack.Screen name="Wallet" getComponent={() => require('./screens/WalletScreen').default} options={{ title: 'Wallet' }} />

        {/* ── W54 tranche 2: profile / notifications / support / transactions ── */}
        <Stack.Screen name="Profile" getComponent={() => require('./screens/ProfileScreen').default} options={{ title: 'Profile' }} />
        <Stack.Screen name="Notifications" getComponent={() => require('./screens/NotificationsScreen').default} options={{ title: 'Notifications' }} />
        <Stack.Screen name="Help" getComponent={() => require('./screens/HelpScreen').default} options={{ title: 'Help' }} />
        <Stack.Screen name="Support" getComponent={() => require('./screens/SupportScreen').default} options={{ title: 'Support' }} />
        <Stack.Screen name="Transactions" getComponent={() => require('./screens/TransactionsScreen').default} options={{ title: 'Transactions' }} />
        <Stack.Screen name="TransactionDetail" getComponent={() => require('./screens/TransactionDetailScreen').default} options={{ title: 'Transaction' }} />

        {/* ── W55 tranche 3: final 14 screens — PERF-BLOCKER closed ── */}
        <Stack.Screen name="ReceiveMoney" getComponent={() => require('./screens/ReceiveMoneyScreen').default} options={{ title: 'Receive Money' }} />
        <Stack.Screen name="ExchangeRates" getComponent={() => require('./screens/ExchangeRatesScreen').default} options={{ title: 'Exchange Rates' }} />
        <Stack.Screen name="RateCalculator" getComponent={() => require('./screens/RateCalculatorScreen').default} options={{ title: 'Rate Calculator' }} />
        <Stack.Screen name="Beneficiaries" getComponent={() => require('./screens/BeneficiariesScreen').default} options={{ title: 'Beneficiaries' }} />
        <Stack.Screen name="BeneficiaryList" getComponent={() => require('./screens/BeneficiaryListScreen').default} options={{ title: 'My Beneficiaries' }} />
        <Stack.Screen name="BeneficiaryManagement" getComponent={() => require('./screens/BeneficiaryManagementScreen').default} options={{ title: 'Manage Beneficiary' }} />
        <Stack.Screen name="Cards" getComponent={() => require('./screens/CardsScreen').default} options={{ title: 'Cards' }} />
        <Stack.Screen name="KYC" getComponent={() => require('./screens/KYCScreen').default} options={{ title: 'KYC' }} />
        <Stack.Screen name="AgentPerformance" getComponent={() => require('./screens/AgentPerformanceScreen').default} options={{ title: 'Agent Performance' }} />
        <Stack.Screen name="CustomerWallet" getComponent={() => require('./screens/CustomerWalletScreen').default} options={{ title: 'Customer Wallet' }} />
        <Stack.Screen name="NotificationPreferences" getComponent={() => require('./screens/NotificationPreferencesScreen').default} options={{ title: 'Notification Preferences' }} />
        <Stack.Screen name="MultiCurrency" getComponent={() => require('./screens/MultiCurrencyScreen').default} options={{ title: 'Multi-Currency' }} />
        <Stack.Screen name="ComplianceScheduling" getComponent={() => require('./screens/ComplianceSchedulingScreen').default} options={{ title: 'Compliance Schedules' }} />
        <Stack.Screen name="AuditExport" getComponent={() => require('./screens/AuditExportScreen').default} options={{ title: 'Audit Export' }} />

        {/* ── Existing screens, lazily registered (module eval deferred) ── */}
        <Stack.Screen name="PinSetup" getComponent={() => require('./screens/PinSetupScreen').default} options={{ title: 'Set PIN' }} />
        {/* 2026-09-19 (verifier fix): BiometricSetup/TransactionDetails/
            PaymentRetry/AddBeneficiary screen modules export NAMED components
            only — `.default` resolves to undefined and crashes on navigation. */}
        <Stack.Screen name="BiometricSetup" getComponent={() => require('./screens/BiometricSetupScreen').BiometricSetupScreen} options={{ title: 'Enable Biometrics' }} />
        <Stack.Screen name="BiometricAuth" getComponent={() => require('./screens/BiometricAuthScreen').default} options={{ headerShown: false }} />
        <Stack.Screen name="TransactionHistory" getComponent={() => require('./screens/TransactionHistoryScreen').default} options={{ title: 'History' }} />
        {/* 2026-09-22: TransactionDetailsScreen is a NAMED export too (this
            registration was missed by the 2026-09-19 fix; it is on the primary
            path — TransactionHistoryScreen row tap navigates here). */}
        <Stack.Screen name="TransactionDetails" getComponent={() => require('./screens/TransactionDetailsScreen').TransactionDetailsScreen} options={{ title: 'Details' }} />
        <Stack.Screen name="TransferTracking" getComponent={() => require('./screens/TransferTrackingScreen').default} options={{ title: 'Track Transfer' }} />
        <Stack.Screen name="Settings" getComponent={() => require('./screens/SettingsScreen').default} options={{ title: 'Settings' }} />
        <Stack.Screen name="SendMoney" getComponent={() => require('./screens/SendMoneyScreen').default} options={{ title: 'Send Money' }} />
        <Stack.Screen name="QRCodeScanner" getComponent={() => require('./screens/QRCodeScannerScreen').default} options={{ title: 'Scan QR' }} />
        <Stack.Screen name="RateLock" getComponent={() => require('./screens/RateLockScreen').default} options={{ title: 'Lock Rate' }} />
        <Stack.Screen name="PaymentMethods" getComponent={() => require('./screens/PaymentMethodsScreen').default} options={{ title: 'Payment Methods' }} />
        <Stack.Screen name="PaymentRetry" getComponent={() => require('./screens/PaymentRetryScreen').PaymentRetryScreen} options={{ title: 'Retry Payment' }} />
        <Stack.Screen name="AddBeneficiary" getComponent={() => require('./screens/AddBeneficiaryScreen').AddBeneficiaryScreen} options={{ title: 'Add Beneficiary' }} />
        <Stack.Screen name="VirtualCard" getComponent={() => require('./screens/VirtualCardScreen').default} options={{ title: 'Virtual Card' }} />
        <Stack.Screen name="SavingsGoals" getComponent={() => require('./screens/SavingsGoalsScreen').default} options={{ title: 'Savings Goals' }} />
        <Stack.Screen name="RecurringPayments" getComponent={() => require('./screens/RecurringPaymentsScreen').default} options={{ title: 'Recurring Payments' }} />
        <Stack.Screen name="ReferralProgram" getComponent={() => require('./screens/ReferralProgramScreen').default} options={{ title: 'Refer & Earn' }} />
        <Stack.Screen name="KYCVerification" getComponent={() => require('./screens/KYCVerificationScreen').default} options={{ title: 'Document Verification' }} />
        <Stack.Screen name="SecuritySettings" getComponent={() => require('./screens/SecuritySettingsScreen').default} options={{ title: 'Security' }} />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
