import { StatusBar } from 'expo-status-bar';
import { useState, useEffect, useRef } from 'react';
import { StyleSheet, Text, View, Switch } from 'react-native';
import * as Location from 'expo-location';

export default function App() {
  const [isTracking, setIsTracking] = useState(false);
  const [location, setLocation] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const intervalRef = useRef(null);

  const getLocation = async () => {
    try {
      const currentLocation = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      });
      setLocation(currentLocation);
      setLastUpdated(new Date());
      setErrorMsg(null);
    } catch (error) {
      setErrorMsg('Failed to get location: ' + error.message);
    }
  };

  const toggleTracking = async (value) => {
    if (value) {
      // Request permission when enabling tracking
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        setErrorMsg('Permission to access location was denied');
        return;
      }

      setIsTracking(true);
      setErrorMsg(null);

      // Get location immediately
      await getLocation();

      // Set up interval to get location every minute (60000ms)
      intervalRef.current = setInterval(getLocation, 60000);
    } else {
      setIsTracking(false);
      // Clear the interval when tracking is disabled
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    }
  };

  // Cleanup interval on unmount
  useEffect(() => {
    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
      }
    };
  }, []);

  const formatTime = (date) => {
    if (!date) return '';
    return date.toLocaleTimeString();
  };

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Location Tracker</Text>

      <View style={styles.toggleContainer}>
        <Text style={styles.toggleLabel}>
          {isTracking ? 'Tracking Enabled' : 'Tracking Disabled'}
        </Text>
        <Switch
          value={isTracking}
          onValueChange={toggleTracking}
          trackColor={{ false: '#767577', true: '#81b0ff' }}
          thumbColor={isTracking ? '#007AFF' : '#f4f3f4'}
        />
      </View>

      {errorMsg && <Text style={styles.error}>{errorMsg}</Text>}

      {isTracking && location && (
        <View style={styles.locationContainer}>
          <Text style={styles.coordTitle}>Your Coordinates</Text>
          <View style={styles.coordBox}>
            <Text style={styles.coordLabel}>Latitude</Text>
            <Text style={styles.coordValue}>
              {location.coords.latitude.toFixed(6)}
            </Text>
          </View>
          <View style={styles.coordBox}>
            <Text style={styles.coordLabel}>Longitude</Text>
            <Text style={styles.coordValue}>
              {location.coords.longitude.toFixed(6)}
            </Text>
          </View>
          {location.coords.altitude !== null && (
            <View style={styles.coordBox}>
              <Text style={styles.coordLabel}>Altitude</Text>
              <Text style={styles.coordValue}>
                {location.coords.altitude.toFixed(2)} m
              </Text>
            </View>
          )}
          <View style={styles.coordBox}>
            <Text style={styles.coordLabel}>Accuracy</Text>
            <Text style={styles.coordValue}>
              {location.coords.accuracy.toFixed(2)} m
            </Text>
          </View>
          {lastUpdated && (
            <Text style={styles.lastUpdated}>
              Last updated: {formatTime(lastUpdated)}
            </Text>
          )}
          <Text style={styles.updateNote}>Updates every minute</Text>
        </View>
      )}

      {isTracking && !location && !errorMsg && (
        <Text style={styles.loading}>Getting location...</Text>
      )}

      <StatusBar style="auto" />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#f5f5f5',
    alignItems: 'center',
    justifyContent: 'flex-start',
    paddingTop: 80,
    paddingHorizontal: 20,
  },
  title: {
    fontSize: 28,
    fontWeight: 'bold',
    marginBottom: 40,
    color: '#333',
  },
  toggleContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#fff',
    padding: 20,
    borderRadius: 12,
    width: '100%',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
  },
  toggleLabel: {
    fontSize: 18,
    color: '#333',
  },
  error: {
    color: '#ff3b30',
    marginTop: 20,
    textAlign: 'center',
    fontSize: 14,
  },
  locationContainer: {
    backgroundColor: '#fff',
    padding: 20,
    borderRadius: 12,
    width: '100%',
    marginTop: 30,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 3,
  },
  coordTitle: {
    fontSize: 20,
    fontWeight: '600',
    marginBottom: 20,
    textAlign: 'center',
    color: '#333',
  },
  coordBox: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#eee',
  },
  coordLabel: {
    fontSize: 16,
    color: '#666',
  },
  coordValue: {
    fontSize: 16,
    fontWeight: '500',
    color: '#007AFF',
  },
  lastUpdated: {
    marginTop: 20,
    fontSize: 14,
    color: '#888',
    textAlign: 'center',
  },
  updateNote: {
    marginTop: 8,
    fontSize: 12,
    color: '#aaa',
    textAlign: 'center',
  },
  loading: {
    marginTop: 30,
    fontSize: 16,
    color: '#666',
  },
});
