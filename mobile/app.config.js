
const cleartext = process.env.ALLOW_CLEARTEXT === '1';

module.exports = {
  expo: {
    owner: 'levy59s-team',
    name: 'ItzBot Manager',
    slug: 'itzbot-manager',
    scheme: 'itzbot',
    version: '1.0.0',
    orientation: 'portrait',
    userInterfaceStyle: 'dark',
    icon: './assets/icon.png',
    backgroundColor: '#0B0B0C',

    splash: {
      image: './assets/splash.png',
      resizeMode: 'contain',
      backgroundColor: '#0B0B0C'
    },

    android: {
      package: 'com.itzbot.manager',
      versionCode: 1,
      adaptiveIcon: {
        foregroundImage: './assets/adaptive-icon.png',
        backgroundColor: '#0B0B0C'
      },
      permissions: []
    },

    plugins: [
      'expo-secure-store',
      [
        'expo-build-properties',
        {
          android: {
            usesCleartextTraffic: cleartext,
            compileSdkVersion: 35,
            targetSdkVersion: 34,
            minSdkVersion: 24
          }
        }
      ]
    ],

    extra: {
      eas: {
        projectId: '503742db-e462-47d1-bf59-c8bc302d4679'
      }
    }
  }
};
