import { ContactShadows, Environment, useGLTF } from "@react-three/drei";
import { Canvas, useFrame } from "@react-three/fiber";
import { Suspense, useEffect, useMemo, useRef, type MutableRefObject } from "react";
import { Box3, Color, Vector3, type Group, type Mesh, type MeshStandardMaterial } from "three";

export type ShowMotion = { yaw: number; tilt: number; spin: boolean };

useGLTF.preload("/models/toycar.glb");

function Car({ color, motion }: { color: string; motion: MutableRefObject<ShowMotion> }) {
  const gltf = useGLTF("/models/toycar.glb");
  const scene = useMemo(() => gltf.scene.clone(true), [gltf.scene]);
  const group = useRef<Group>(null);
  const spin = useRef(0.6);

  useEffect(() => {
    const box = new Box3().setFromObject(scene);
    const size = box.getSize(new Vector3());
    const center = box.getCenter(new Vector3());
    scene.position.sub(center);
    const scale = 2.35 / Math.max(size.x, size.y, size.z, 0.001);
    scene.scale.setScalar(scale);
    scene.traverse((node) => {
      const mesh = node as Mesh;
      if (!mesh.isMesh || Array.isArray(mesh.material)) return;
      const source = mesh.material as MeshStandardMaterial;
      if (!source.color) return;
      const copy = source.clone();
      mesh.material = copy;
      const name = `${mesh.name} ${copy.name ?? ""}`.toLowerCase();
      if (/glass|window|lamp|light|wheel|tire|tyre|chrome|metal|interior/.test(name)) return;
      copy.color = new Color(color);
    });
  }, [scene, color]);

  useFrame((_, delta) => {
    if (!group.current) return;
    if (motion.current.spin) spin.current += delta * 0.18;
    const base = motion.current.spin ? spin.current : 0.9;
    group.current.rotation.y = base + motion.current.yaw + motion.current.tilt * 0.45;
  });

  return <primitive ref={group} object={scene} />;
}

export function Showroom({ color, motion }: { color: string; motion: MutableRefObject<ShowMotion> }) {
  return (
    <Canvas camera={{ position: [3.4, 1.25, 4.4], fov: 32 }} dpr={[1, 1.6]} gl={{ antialias: true }}>
      <color attach="background" args={["#f5f5f5"]} />
      <ambientLight intensity={0.35} />
      <directionalLight position={[4, 6, 3]} intensity={1.4} />
      <Suspense fallback={null}>
        <Environment preset="studio" />
        <Car color={color} motion={motion} />
        <ContactShadows position={[0, -0.72, 0]} opacity={0.38} scale={8} blur={2.6} far={3} />
      </Suspense>
    </Canvas>
  );
}

export function canShow3d(): boolean {
  if (typeof window === "undefined") return false;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return false;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (memory != null && memory > 0 && memory < 4) return false;
  return true;
}
